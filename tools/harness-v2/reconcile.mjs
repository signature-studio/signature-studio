#!/usr/bin/env node
// tools/harness-v2/reconcile.mjs [--json] [--snapshot FILE]
// Stateless read-only Reconciler inspecting open PRs, active runs, decompose-requests, and main health in <3s.
// All issue state transitions live in GitHub Project #3 + pm-work/project-bridge (zero V1 labels).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_DECOMPOSE_PER_ISSUE, analyzeAttemptHistory } from './model-router.mjs';

const MAIN_WORKFLOWS = ['engine-build', 'app-ci'];
const ACTIVE_RUN_STATUSES = ['in_progress', 'queued', 'pending'];
const ACTIVE_RUN_FIELDS = 'databaseId,workflowName,displayTitle,status,conclusion,createdAt,headSha';

export function mergeActiveRuns(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const run of Array.isArray(list) ? list : []) {
      if (!run || run.status === 'completed') continue;
      const key = run.databaseId ?? run.id;
      if (key != null) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(run);
    }
  }
  return out;
}

export function fetchActiveRuns(repo, runJson = ghJson) {
  return mergeActiveRuns(
    ...ACTIVE_RUN_STATUSES.map((status) =>
      runJson(['run', 'list', '--repo', repo, '--status', status, '--limit', '100', '--json', ACTIVE_RUN_FIELDS]),
    ),
  );
}

export function selectMainPushRuns(runs = []) {
  return (Array.isArray(runs) ? runs : []).filter(
    (r) => r && MAIN_WORKFLOWS.includes(r.workflowName) && r.headBranch === 'main' && r.event === 'push',
  );
}

export function reconcileState(snapshot, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();

  const activeIssueNumbers = new Set();
  for (const run of snapshot.activeRuns ?? []) {
    if (run.status === 'completed') continue;
    const m = /#(\d+)/.exec(String(run.displayTitle ?? run.name ?? ''));
    if (m) activeIssueNumbers.add(Number(m[1]));
    for (const j of run.jobs ?? []) {
      const jm = /#(\d+)/.exec(String(j.name ?? ''));
      if (jm && j.status !== 'completed') activeIssueNumbers.add(Number(jm[1]));
    }
  }

  const actions = [];
  const inProgressIssues = [];
  const truncatedCommentsIssues = [];
  const truncatedBlockedIssues = [];
  const blockedCount = (snapshot.openIssues ?? []).filter((i) => i.blocked).length;

  for (const issue of snapshot.openIssues ?? []) {
    const history = analyzeAttemptHistory(issue.comments ?? []);
    if (issue.commentsTruncated) truncatedCommentsIssues.push(issue.number);
    if (issue.blockedTruncated) truncatedBlockedIssues.push(issue.number);
    if (issue.projectStatus === 'In progress' || activeIssueNumbers.has(issue.number)) {
      inProgressIssues.push(issue.number);
    }
    if (
      history.requestDecompose ||
      (history.decomposeRequestedSeen &&
        !history.pmDecomposedSinceUnblock &&
        history.pmDecomposedCount < MAX_DECOMPOSE_PER_ISSUE)
    ) {
      actions.push({
        kind: 'decompose-requested',
        issue: issue.number,
        failedAttempts: history.failedAttempts,
        reason: `OPENCODE_MODEL_SLOW single-shot used (${history.slowSubstantiveAttempts}); continuing on OPENCODE_MODEL with PM prerequisite check`,
      });
    }
  }

  const mergeReadyPrs = [];
  const failingPrs = [];
  for (const pr of snapshot.openPrs ?? []) {
    if (pr.isDraft) continue;
    const checks = pr.statusCheckRollup ?? [];
    const hasChecks = checks.length > 0;
    const allGreen = hasChecks && checks.every((c) => (c.conclusion ?? c.state) === 'SUCCESS' || (c.conclusion ?? c.state) === 'SKIPPED');
    const anyFailed = checks.some((c) => ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(c.conclusion ?? c.state));
    if (allGreen && pr.mergeable !== 'CONFLICTING') {
      mergeReadyPrs.push(pr.number);
      actions.push({ kind: 'enqueue-merge', pr: pr.number, headRef: pr.headRefName });
    } else if (anyFailed) {
      failingPrs.push(pr.number);
      actions.push({ kind: 'flag-pr-failure', pr: pr.number, headRef: pr.headRefName });
    }
  }

  const mainHealth = {};
  const mainPushRuns = selectMainPushRuns(snapshot.mainRuns ?? []);
  for (const wf of MAIN_WORKFLOWS) {
    const latest = mainPushRuns.find((r) => r.workflowName === wf && r.status === 'completed');
    mainHealth[wf] = latest ? { id: latest.databaseId, conclusion: latest.conclusion, headSha: latest.headSha } : null;
    if (latest && latest.conclusion === 'failure') {
      actions.push({ kind: 'alert-red-main', workflow: wf, runId: latest.databaseId, headSha: latest.headSha });
    }
  }

  return {
    timestamp: new Date(nowMs).toISOString(),
    summary: {
      openIssues: (snapshot.openIssues ?? []).length,
      inProgressIssues: inProgressIssues.length,
      blockedIssues: blockedCount,
      truncatedCommentsIssues,
      truncatedBlockedIssues,
      activeRuns: (snapshot.activeRuns ?? []).filter((r) => r.status !== 'completed').length,
      openPrs: (snapshot.openPrs ?? []).length,
      mergeReadyPrs: mergeReadyPrs.length,
      failingPrs: failingPrs.length,
      mainHealth,
    },
    actions,
  };
}

const LIVE_ISSUES_GRAPHQL = `
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        updatedAt
        blockedBy(first: 20) { pageInfo { hasNextPage } nodes { state } }
        projectItems(first: 10) {
          nodes {
            project { number }
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
          }
        }
        comments(last: 100) {
          pageInfo { hasPreviousPage }
          nodes {
            author { __typename login }
            body
          }
        }
      }
    }
  }
}
`;

export function normalizeGraphqlAuthorLogin(author) {
  const login = String(author?.login ?? '').trim();
  if (!login) return '';
  if (author?.__typename === 'Bot' && !login.endsWith('[bot]')) {
    return `${login}[bot]`;
  }
  return login;
}

export function mapGraphqlIssueNode(node, projectNumber = 3) {
  const projectItem = (node?.projectItems?.nodes ?? []).find(
    (item) => Number(item?.project?.number) === projectNumber,
  );
  return {
    number: Number(node?.number ?? 0),
    title: String(node?.title ?? ''),
    updatedAt: String(node?.updatedAt ?? ''),
    projectStatus: projectItem?.fieldValueByName?.name ?? null,
    blocked: (node?.blockedBy?.nodes ?? []).some((b) => String(b?.state ?? '').toUpperCase() === 'OPEN'),
    blockedTruncated: Boolean(node?.blockedBy?.pageInfo?.hasNextPage),
    commentsTruncated: Boolean(node?.comments?.pageInfo?.hasPreviousPage),
    comments: (node?.comments?.nodes ?? []).map((c) => ({
      user: {
        type: c?.author?.__typename === 'Bot' ? 'Bot' : 'User',
        login: normalizeGraphqlAuthorLogin(c?.author),
      },
      body: typeof c?.body === 'string' ? c.body : '',
    })),
  };
}

export function mapGraphqlIssuesPages(pages, projectNumber = 3) {
  const list = Array.isArray(pages) ? pages : pages ? [pages] : [];
  const out = [];
  for (const page of list) {
    for (const node of page?.data?.repository?.issues?.nodes ?? []) {
      if (node) out.push(mapGraphqlIssueNode(node, projectNumber));
    }
  }
  return out;
}

function ghJson(args) {
  const out = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

function fetchLiveSnapshot(repo) {
  const [owner, name] = String(repo).split('/');
  const issuePages = ghJson([
    'api', 'graphql', '--paginate', '--slurp',
    '-F', `owner=${owner}`,
    '-F', `name=${name}`,
    '-f', `query=${LIVE_ISSUES_GRAPHQL}`,
  ]);
  const openIssues = mapGraphqlIssuesPages(issuePages, 3);
  const openPrs = ghJson([
    'pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,title,isDraft,headRefName,mergeable,statusCheckRollup',
  ]);
  const activeRuns = fetchActiveRuns(repo);
  const mainRuns = selectMainPushRuns(
    MAIN_WORKFLOWS.flatMap((wf) =>
      ghJson([
        'run', 'list', '--repo', repo, '--workflow', `${wf}.yml`, '--branch', 'main', '--event', 'push', '--status', 'completed', '--limit', '5',
        '--json', 'databaseId,workflowName,displayTitle,status,conclusion,createdAt,headSha,headBranch,event',
      ]),
    ),
  );
  return { openIssues, openPrs, activeRuns, mainRuns };
}

function main(argv) {
  let asJson = false;
  let snapshotFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') asJson = true;
    else if (argv[i] === '--snapshot' && argv[i + 1]) snapshotFile = argv[++i];
    else {
      process.stderr.write('usage: reconcile.mjs [--json] [--snapshot FILE]\n');
      return 2;
    }
  }
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || 'signature-studio/signature-studio';
  const snapshot = snapshotFile ? JSON.parse(readFileSync(snapshotFile, 'utf8')) : fetchLiveSnapshot(repo);
  const result = reconcileState(snapshot);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(`[reconcile ${result.timestamp}] open=${s.openIssues} inProgress=${s.inProgressIssues} activeRuns=${s.activeRuns} prs=${s.openPrs} (ready=${s.mergeReadyPrs}, failing=${s.failingPrs}) actions=${result.actions.length}\n`);
    for (const a of result.actions) process.stdout.write(`  - ${a.kind}: ${JSON.stringify(a)}\n`);
  }
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`reconcile: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
