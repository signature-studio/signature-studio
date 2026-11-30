#!/usr/bin/env node
// tools/harness-v2/reconcile.mjs [--dry-run] [--json] [--snapshot FILE]
// Stateless Event-Driven Reconciler replacing `.tmp-watch.sh` (which blocked for 3-5h inside `gh run watch`
// and silently capped closed issues at `--limit 500`) and eliminating the $584 monolithic PM session.
// Run on a 60s systemd timer or webhook trigger: inspects ALL open PRs, active runs, and labeled issues in <3s.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countFailedAttempts, MAX_FAILED_ATTEMPTS } from './model-router.mjs';

const STALE_RUNNING_MS = 15 * 60 * 1000;

export function reconcileState(snapshot, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const maxAttempts = opts.maxAttempts ?? MAX_FAILED_ATTEMPTS;
  const staleMs = opts.staleRunningMs ?? STALE_RUNNING_MS;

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
  const runningIssues = [];
  const blockedCount = (snapshot.openIssues ?? []).filter((i) => i.blocked).length;

  for (const issue of snapshot.openIssues ?? []) {
    const labels = new Set((issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)));
    const updatedMs = issue.updatedAt ? Date.parse(issue.updatedAt) : nowMs;
    const failedAttempts = issue.failedAttempts ?? countFailedAttempts(issue.comments ?? []);

    if (labels.has('running')) {
      runningIssues.push(issue.number);
      const hasActiveRun = activeIssueNumbers.has(issue.number);
      if (!hasActiveRun && nowMs - updatedMs >= staleMs) {
        actions.push({
          kind: 'clear-stale-running',
          issue: issue.number,
          reason: `labeled running with no active workflow run for ${Math.round((nowMs - updatedMs) / 60000)}m`,
        });
      }
    }

    if (failedAttempts >= maxAttempts && !labels.has('needs-split')) {
      actions.push({
        kind: 'mark-needs-split',
        issue: issue.number,
        failedAttempts,
        reason: `circuit breaker: ${failedAttempts} failed attempts >= ${maxAttempts}`,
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
  for (const wf of ['engine-build', 'app-ci', 'deploy']) {
    const latest = (snapshot.mainRuns ?? []).find((r) => r.workflowName === wf && r.status === 'completed');
    mainHealth[wf] = latest ? { id: latest.databaseId, conclusion: latest.conclusion, headSha: latest.headSha } : null;
    if (latest && latest.conclusion === 'failure') {
      actions.push({ kind: 'alert-red-main', workflow: wf, runId: latest.databaseId, headSha: latest.headSha });
    }
  }

  return {
    timestamp: new Date(nowMs).toISOString(),
    summary: {
      openIssues: (snapshot.openIssues ?? []).length,
      runningIssues: runningIssues.length,
      blockedIssues: blockedCount,
      activeRuns: (snapshot.activeRuns ?? []).filter((r) => r.status !== 'completed').length,
      openPrs: (snapshot.openPrs ?? []).length,
      mergeReadyPrs: mergeReadyPrs.length,
      failingPrs: failingPrs.length,
      mainHealth,
    },
    actions,
  };
}

function ghJson(args) {
  const out = execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

function fetchLiveSnapshot(repo) {
  const openIssues = ghJson([
    'api', '--paginate', `repos/${repo}/issues?state=open&per_page=100`,
    '--jq', '[.[] | select(.pull_request == null) | {number, title, updatedAt: .updated_at, labels: [.labels[].name]}]',
  ]);
  const openPrs = ghJson([
    'pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100',
    '--json', 'number,title,isDraft,headRefName,mergeable,statusCheckRollup',
  ]);
  const activeRuns = ghJson([
    'run', 'list', '--repo', repo, '--limit', '50',
    '--json', 'databaseId,workflowName,displayTitle,status,conclusion,createdAt,headSha',
  ]);
  const mainRuns = activeRuns.filter((r) => ['engine-build', 'app-ci', 'deploy'].includes(r.workflowName));
  return { openIssues, openPrs, activeRuns, mainRuns };
}

function applyActions(repo, actions) {
  for (const a of actions) {
    if (a.kind === 'clear-stale-running') {
      execFileSync('gh', ['issue', 'edit', String(a.issue), '--repo', repo, '--remove-label', 'running'], { stdio: 'inherit' });
    } else if (a.kind === 'mark-needs-split') {
      execFileSync('gh', ['issue', 'edit', String(a.issue), '--repo', repo, '--add-label', 'needs-split', '--remove-label', 'running'], { stdio: 'inherit' });
    }
  }
}

function main(argv) {
  let dryRun = true;
  let asJson = false;
  let snapshotFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') dryRun = false;
    else if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--json') asJson = true;
    else if (argv[i] === '--snapshot' && argv[i + 1]) snapshotFile = argv[++i];
    else {
      process.stderr.write('usage: reconcile.mjs [--dry-run|--apply] [--json] [--snapshot FILE]\n');
      return 2;
    }
  }
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || 'signature-studio/signature-studio';
  const snapshot = snapshotFile ? JSON.parse(readFileSync(snapshotFile, 'utf8')) : fetchLiveSnapshot(repo);
  const result = reconcileState(snapshot);
  if (!dryRun && !snapshotFile) applyActions(repo, result.actions);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(`[reconcile ${result.timestamp}] open=${s.openIssues} running=${s.runningIssues} activeRuns=${s.activeRuns} prs=${s.openPrs} (ready=${s.mergeReadyPrs}, failing=${s.failingPrs}) actions=${result.actions.length}\n`);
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
