// spec/harness/run-worker-wait-diag.test.mjs
// Verifies L-138 compliance and diagnostic preservation when opencode exits non-zero in tools/harness/run-worker.sh:
// - never aborts the GitHub Actions step non-zero (always exits 0, setting GITHUB_OUTPUT ok=true|false)
// - always captures opencode exit code + sanitized stderr tail in step stderr and agent-diag.txt (redacting paths/tokens)
// - preserves clean committed work so mechanical judge can verify it (e.g. #2497 run 50584705637)
// - rejects dirty working trees and ALLOW_UNCHANGED_PR_DIFF=true when opencode exits non-zero
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './_isolated-home.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_WORKER = path.join(REPO, 'tools', 'harness', 'run-worker.sh');

const GIT_ENV = {
  ...isolatedEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

const FAKE_OPENCODE = `#!/usr/bin/env bash
set -euo pipefail
cat > /dev/null
case "$MODE" in
  nonzero-stderr)
    printf '\\033[31mOpenRouter stream aborted at /home/runner/work/repo/file.ts token ghp_%s\\033[0m\\n' "$(printf 'Z%.0s' {1..36})" >&2
    exit 1
    ;;
  nonzero-upstream)
    echo "ProviderAuthError: HTTP 502 bad gateway" >&2
    exit 2
    ;;
  nonzero-empty)
    exit 1
    ;;
  nonzero-report-only)
    printf '%s\\n' "## Conclusion" "Stopped mid-run after collecting diagnostics and exceeding 64 bytes cleanly."
    exit 1
    ;;
  nonzero-clean-commit)
    echo "fixed" > work.txt
    git add work.txt
    git -c commit.gpgsign=false -c tag.gpgsign=false commit -qm "work"
    echo "Committed clean fix and ran tests."
    echo "post-turn telemetry disconnect" >&2
    exit 1
    ;;
  nonzero-dirty-commit)
    echo "part1" > work.txt
    git add work.txt
    git -c commit.gpgsign=false -c tag.gpgsign=false commit -qm "part1"
    echo "halfway" > partial.txt
    echo "stream terminated mid-edit" >&2
    exit 1
    ;;
  nonzero-unchanged)
    echo "provider timeout before verification" >&2
    exit 1
    ;;
esac
`;

function setupRepo(dir) {
  const repo = path.join(dir, 'repo');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  const git = (...a) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_ENV,
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'AGENTS\n');
  git('add', 'AGENTS.md');
  git('commit', '-qm', 'init');
  fs.writeFileSync(path.join(tmp, 'task.md'), 'Task\n');
  fs.writeFileSync(path.join(tmp, 'issue.json'), JSON.stringify({ number: 2497, state: 'open' }));
  const op = path.join(dir, 'fake-opencode.sh');
  fs.writeFileSync(op, FAKE_OPENCODE, { mode: 0o755 });
  return { repo, tmp, op, mainSha: git('rev-parse', 'HEAD'), git };
}

function runWorker(ctx, mode, extraEnv = {}) {
  const out = path.join(ctx.tmp, 'out');
  const ghOut = path.join(ctx.tmp, `gh-out-${mode}.txt`);
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(path.join(ctx.tmp, 'stderr.log'), { force: true });
  fs.writeFileSync(ghOut, '');
  ctx.git('reset', '-q', '--hard', ctx.mainSha);
  ctx.git('clean', '-qfd');
  const res = spawnSync('bash', [RUN_WORKER], {
    cwd: ctx.repo,
    encoding: 'utf8',
    env: {
      ...GIT_ENV,
      ISSUE: '2497',
      MAIN_SHA: ctx.mainSha,
      RUNNER_TEMP: ctx.tmp,
      GITHUB_OUTPUT: ghOut,
      GITHUB_ENV: '',
      GITHUB_PATH: '',
      OPENCODE_BIN: ctx.op,
      MODE: mode,
      ...extraEnv,
    },
  });
  const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8') : '');
  return {
    res,
    ghOutput: fs.readFileSync(ghOut, 'utf8'),
    meta: read('meta.json') ? JSON.parse(read('meta.json')) : null,
    diag: read('agent-diag.txt'),
  };
}

test('non-zero opencode exit with zero commits exits 0 (L-138), logs sanitized stderr, and writes agent-diag.txt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-wait-'));
  try {
    const ctx = setupRepo(dir);

    const generic = runWorker(ctx, 'nonzero-stderr');
    assert.equal(generic.res.status, 0, generic.res.stderr);
    assert.match(generic.ghOutput, /^ok=false$/m);
    assert.equal(generic.meta?.agentOk, false);
    assert.match(generic.diag, /opencode exited non-zero \(1\) with zero new commits; stderr tail:/);
    assert.match(generic.diag, /OpenRouter stream aborted at <path> token <redacted>/);
    assert.doesNotMatch(generic.diag, /ghp_Z{20}|\/home\/runner/);
    assert.equal(generic.diag.includes('\u001b['), false);
    assert.match(generic.res.stderr, /opencode exited non-zero \(rc=1\)/);
    assert.doesNotMatch(generic.res.stderr, /ghp_Z{20}|\/home\/runner/);

    const upstream = runWorker(ctx, 'nonzero-upstream');
    assert.equal(upstream.res.status, 0, upstream.res.stderr);
    assert.match(upstream.ghOutput, /^ok=false$/m);
    assert.equal(upstream.meta?.agentOk, false);
    assert.match(
      upstream.diag,
      /upstream\/runner error in opencode stderr with zero new commits \(opencode exited 2\)\nProviderAuthError: HTTP 502/,
    );

    const empty = runWorker(ctx, 'nonzero-empty');
    assert.equal(empty.res.status, 0, empty.res.stderr);
    assert.match(empty.ghOutput, /^ok=false$/m);
    assert.equal(empty.meta?.agentOk, false);
    assert.match(
      empty.diag,
      /opencode exited non-zero \(1\) with zero new commits \(empty stderr and empty report\.md\)/,
    );

    const reportOnly = runWorker(ctx, 'nonzero-report-only');
    assert.equal(reportOnly.res.status, 0, reportOnly.res.stderr);
    assert.match(reportOnly.ghOutput, /^ok=false$/m);
    assert.match(
      reportOnly.diag,
      /opencode exited non-zero \(1\) with zero new commits \(empty stderr\); report excerpt:/,
    );
    assert.match(reportOnly.diag, /Stopped mid-run after collecting diagnostics/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-zero opencode exit preserves clean commits for judge but rejects dirty trees and ci-rerun unchanged diffs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-wait-'));
  try {
    const ctx = setupRepo(dir);

    const cleanCommit = runWorker(ctx, 'nonzero-clean-commit');
    assert.equal(cleanCommit.res.status, 0, cleanCommit.res.stderr);
    assert.match(cleanCommit.ghOutput, /^ok=true$/m);
    assert.equal(cleanCommit.meta?.agentOk, true);
    assert.equal(cleanCommit.diag, '');
    assert.match(cleanCommit.res.stderr, /opencode exited \(1\) after creating clean commit\(s\); proceeding to judge/);
    assert.match(cleanCommit.res.stderr, /post-turn telemetry disconnect/);

    const dirtyCommit = runWorker(ctx, 'nonzero-dirty-commit');
    assert.equal(dirtyCommit.res.status, 0, dirtyCommit.res.stderr);
    assert.match(dirtyCommit.ghOutput, /^ok=false$/m);
    assert.equal(dirtyCommit.meta?.agentOk, false);
    assert.match(
      dirtyCommit.diag,
      /opencode exited non-zero \(1\) with dirty working tree \(1 uncommitted path\(s\)\)/,
    );
    assert.match(dirtyCommit.diag, /stream terminated mid-edit/);

    const unchanged = runWorker(ctx, 'nonzero-unchanged', { ALLOW_UNCHANGED_PR_DIFF: 'true' });
    assert.equal(unchanged.res.status, 0, unchanged.res.stderr);
    assert.match(unchanged.ghOutput, /^ok=false$/m);
    assert.equal(unchanged.meta?.agentOk, false);
    assert.match(unchanged.diag, /provider timeout before verification/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
