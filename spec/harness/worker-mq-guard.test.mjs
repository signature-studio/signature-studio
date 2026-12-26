// spec/harness/worker-mq-guard.test.mjs
// Verifies Layer A Merge Queue guard across worker/mq-guard.mjs, worker/prep.sh,
// worker/open-pr.sh, and worker/report.sh -> report-worker-attempt.sh (plus L-138 compliance).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lookupQueuedPr, parseQueuedPrResponse } from '../../tools/harness/worker/mq-guard.mjs';
import { BOT_LOGINS } from '../../pm-work/project-bridge/src/config.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { installCloudflareShim } from '../bridge/_helpers.mjs';
import { isolatedEnv } from './_isolated-home.mjs';

installCloudflareShim();
const { parseStructuredReport } = await import('../../pm-work/project-bridge/src/webhooks.ts');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MQ_GUARD = path.join(REPO, 'tools', 'harness', 'worker', 'mq-guard.mjs');
const PREP_SH = path.join(REPO, 'tools', 'harness', 'worker', 'prep.sh');
const OPEN_PR_SH = path.join(REPO, 'tools', 'harness', 'worker', 'open-pr.sh');
const REPORT_SH = path.join(REPO, 'tools', 'harness', 'worker', 'report.sh');

const SAMPLE_SHA = 'b7cd3a1e95f1f67b90736daa615e5a5f64cde566';
const REPO_FULL = 'signature-studio/signature-studio';

const GIT_ENV = {
  ...isolatedEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    ...(cwd ? { cwd } : {}),
    env: GIT_ENV,
    ...opts,
  });
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-mq-guard-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeQueuedGraphqlPayload({
  pr = 2297,
  headSha = SAMPLE_SHA,
  state = 'QUEUED',
  position = 5,
  isCrossRepository = false,
  headRepo = REPO_FULL,
  queued = true,
} = {}) {
  return {
    data: {
      repository: {
        pullRequests: {
          nodes: [
            {
              number: pr,
              headRefOid: headSha,
              isCrossRepository,
              headRepository: { nameWithOwner: headRepo },
              mergeQueueEntry: queued ? { position, state } : null,
            },
          ],
        },
      },
    },
  };
}

describe('worker/mq-guard.mjs pure parsing and lookup', () => {
  it('returns queued metadata for same-repo PRs and ignores forks, non-queued PRs, and invalid SHAs', () => {
    assert.deepEqual(
      parseQueuedPrResponse(makeQueuedGraphqlPayload({ pr: 2297, state: 'UNMERGEABLE', position: 5 }), REPO_FULL),
      {
        queued: true,
        pr: 2297,
        headSha: SAMPLE_SHA,
        mqState: 'UNMERGEABLE',
        position: 5,
      },
    );

    assert.deepEqual(parseQueuedPrResponse(makeQueuedGraphqlPayload({ queued: false }), REPO_FULL), { queued: false });
    assert.deepEqual(parseQueuedPrResponse(makeQueuedGraphqlPayload({ isCrossRepository: true }), REPO_FULL), {
      queued: false,
    });
    assert.deepEqual(parseQueuedPrResponse(makeQueuedGraphqlPayload({ headRepo: 'evil/fork' }), REPO_FULL), {
      queued: false,
    });
    assert.deepEqual(parseQueuedPrResponse(makeQueuedGraphqlPayload({ headSha: 'not-a-sha' }), REPO_FULL), {
      queued: false,
    });
    assert.equal(
      parseQueuedPrResponse(makeQueuedGraphqlPayload({ state: 'bad state; rm -rf' }), REPO_FULL).mqState,
      'UNKNOWN',
    );
  });

  it('picks the lowest Merge Queue position deterministically when multiple queued nodes appear', () => {
    const payload = {
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 3001,
                headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                isCrossRepository: false,
                headRepository: { nameWithOwner: REPO_FULL },
                mergeQueueEntry: { position: 9, state: 'QUEUED' },
              },
              {
                number: 2297,
                headRefOid: SAMPLE_SHA,
                isCrossRepository: false,
                headRepository: { nameWithOwner: REPO_FULL },
                mergeQueueEntry: { position: 3, state: 'AWAITING_CHECKS' },
              },
            ],
          },
        },
      },
    };
    assert.equal(parseQueuedPrResponse(payload, REPO_FULL).pr, 2297);
  });

  it('fails open to {queued:false} on invalid inputs, empty stdout, or GraphQL errors without throwing', () => {
    assert.deepEqual(lookupQueuedPr('invalid', '2252'), { queued: false });
    assert.deepEqual(lookupQueuedPr(REPO_FULL, 'not-a-num'), { queued: false });
    assert.deepEqual(
      lookupQueuedPr(REPO_FULL, '2252', {
        exec: () => '',
      }),
      { queued: false },
    );
    assert.deepEqual(
      lookupQueuedPr(REPO_FULL, '2252', {
        exec: () => {
          throw new Error('simulated network failure');
        },
      }),
      { queued: false },
    );
  });

  it('obeys L-138 with zero explicit non-zero process.exit / exitCode calls in mq-guard.mjs', () => {
    const src = fs.readFileSync(MQ_GUARD, 'utf8');
    assert.doesNotMatch(src, /process\.exit\s*\(|process\.exitCode\s*=/);
  });
});

describe('worker/prep.sh Merge Queue preflight guard', () => {
  it('fails fast with exit 0 and ok=false before writing task.md when PR is already queued in Merge Queue', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      fs.mkdirSync(binDir);
      const ghOut = path.join(tmpDir, 'out.env');
      fs.writeFileSync(ghOut, '');

      const gqlPayload = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, state: 'QUEUED', position: 5 }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(gqlPayload)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo '{"number":2252,"state":"open","title":"Pointer lock","body":"task body"}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [PREP_SH], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO_FULL,
          GH_TOKEN: 'tok',
          ISSUE: '2252',
          ATTEMPT: '17',
          MODEL_TIER: 'primary',
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(
        res.stderr,
        /PR #2297 on agent\/issue-2252 is already queued in Merge Queue \(state=QUEUED, position=5\)/,
      );
      assert.match(fs.readFileSync(ghOut, 'utf8'), /^ok=false$/m);
      assert.equal(fs.existsSync(path.join(tmpDir, 'task.md')), false, 'prep.sh must abort before writing task.md');
      const meta = JSON.parse(fs.readFileSync(path.join(tmpDir, 'out', 'meta.json'), 'utf8'));
      assert.deepEqual(meta, { issue: 2252, stage: 'infra', agentOk: false, judgeOk: false, exportOk: false });
    });
  });

  it('proceeds past the Merge Queue guard and writes task.md when lookup returns queued:false', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      fs.mkdirSync(binDir);
      runGit(repoDir, ['init', '-b', 'main'], { stdio: 'ignore' });
      runGit(repoDir, ['config', 'user.email', 'test@example.com']);
      runGit(repoDir, ['config', 'user.name', 'Test']);
      runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
      runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n');
      runGit(repoDir, ['add', 'README.md']);
      runGit(repoDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
      runGit(repoDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

      const ghOut = path.join(tmpDir, 'out.env');
      fs.writeFileSync(ghOut, '');
      const notQueued = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, queued: false }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(notQueued)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo '{"number":2252,"state":"open","title":"Pointer lock","body":"task body"}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [PREP_SH], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO_FULL,
          GH_TOKEN: 'tok',
          ISSUE: '2252',
          ATTEMPT: '17',
          MODEL_TIER: 'primary',
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(path.join(tmpDir, 'task.md'), 'utf8').trim(), 'task body');
      assert.doesNotMatch(res.stderr, /already queued in Merge Queue/);
    });
  });
});

describe('worker/open-pr.sh Merge Queue pre-push guard', () => {
  it('skips gh pr edit and git push with exit 0 and reason=pr_queued when PR enters Merge Queue before push', () => {
    withTempDir((dir) => {
      const remoteDir = path.join(dir, 'remote.git');
      const workDir = path.join(dir, 'work');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      const ghLog = path.join(tmpDir, 'gh-calls.log');
      fs.mkdirSync(path.join(tmpDir, 'in'), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      runGit(null, ['init', '--bare', remoteDir], { stdio: 'ignore' });
      runGit(null, ['clone', remoteDir, workDir], { stdio: 'ignore' });
      runGit(workDir, ['checkout', '-b', 'main'], { stdio: 'ignore' });
      runGit(workDir, ['config', 'user.email', 'test@example.com']);
      runGit(workDir, ['config', 'user.name', 'Test']);
      runGit(workDir, ['config', 'commit.gpgsign', 'false']);
      runGit(workDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(workDir, 'README.md'), 'init\n');
      runGit(workDir, ['add', 'README.md']);
      runGit(workDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
      runGit(workDir, ['push', '-u', 'origin', 'main'], { stdio: 'ignore' });
      const baseSha = runGit(workDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      fs.writeFileSync(
        path.join(tmpDir, 'in', 'pr.patch'),
        'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n init\n+updated\n',
      );
      fs.writeFileSync(path.join(tmpDir, 'pr-body.md'), 'body\n');

      const gqlPayload = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, state: 'UNMERGEABLE', position: 5 }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(gqlPayload)}
  exit 0
fi
if [[ "$*" == *"pr list"* ]]; then
  printf '2297\\tmain\\n'
  exit 0
fi
if [[ "$*" == *"--jq .state"* ]]; then
  echo "open"
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo '{"state":"open","title":"Pointer lock"}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [OPEN_PR_SH], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO_FULL,
          ISSUE: '2252',
          BASE_SHA: baseSha,
          BASE_BRANCH: 'main',
          RUNNER_TEMP: tmpDir,
          SKIP_MINT_APP_TOKEN: '1',
        },
      });
      assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
      assert.match(
        res.stdout,
        /PR #2297 on agent\/issue-2252 is already queued in Merge Queue .* skipping edit and push to avoid GH006/,
      );
      const outcome = JSON.parse(fs.readFileSync(path.join(tmpDir, 'pr-out', 'open-pr.json'), 'utf8'));
      assert.deepEqual(outcome, {
        issue: 2252,
        ok: false,
        skipped: true,
        reason: 'pr_queued',
        pr: 2297,
        head_sha: SAMPLE_SHA,
        mq_state: 'UNMERGEABLE',
      });
      const ghCalls = fs.readFileSync(ghLog, 'utf8');
      assert.doesNotMatch(ghCalls, /\bpr edit\b/, 'open-pr.sh must not call gh pr edit when PR is in Merge Queue');
      const pushedRef = runGit(null, ['ls-remote', '--heads', remoteDir, 'agent/issue-2252'], {
        encoding: 'utf8',
      });
      assert.equal(pushedRef.trim(), '', 'open-pr.sh must not push to an MQ-locked branch');
    });
  });

  it('pushes and writes ok=true when Merge Queue lookup fails open (not queued / API outage)', () => {
    withTempDir((dir) => {
      const remoteDir = path.join(dir, 'remote.git');
      const workDir = path.join(dir, 'work');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(path.join(tmpDir, 'in'), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      runGit(null, ['init', '--bare', remoteDir], { stdio: 'ignore' });
      runGit(null, ['clone', remoteDir, workDir], { stdio: 'ignore' });
      runGit(workDir, ['checkout', '-b', 'main'], { stdio: 'ignore' });
      runGit(workDir, ['config', 'user.email', 'test@example.com']);
      runGit(workDir, ['config', 'user.name', 'Test']);
      runGit(workDir, ['config', 'commit.gpgsign', 'false']);
      runGit(workDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(workDir, 'README.md'), 'init\n');
      runGit(workDir, ['add', 'README.md']);
      runGit(workDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
      runGit(workDir, ['push', '-u', 'origin', 'main'], { stdio: 'ignore' });
      const baseSha = runGit(workDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      fs.writeFileSync(
        path.join(tmpDir, 'in', 'pr.patch'),
        'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n init\n+updated\n',
      );
      fs.writeFileSync(path.join(tmpDir, 'pr-body.md'), 'body\n');

      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  echo "simulated graphql error" >&2
  exit 1
fi
if [[ "$*" == *"pr list"* ]]; then
  printf '2297\\tmain\\n'
  exit 0
fi
if [[ "$*" == *"pr edit"* ]]; then
  exit 0
fi
if [[ "$*" == *"--jq .state"* ]]; then
  echo "open"
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo '{"state":"open","title":"Pointer lock"}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [OPEN_PR_SH], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO_FULL,
          ISSUE: '2252',
          BASE_SHA: baseSha,
          BASE_BRANCH: 'main',
          RUNNER_TEMP: tmpDir,
          SKIP_MINT_APP_TOKEN: '1',
        },
      });
      assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
      const outcome = JSON.parse(fs.readFileSync(path.join(tmpDir, 'pr-out', 'open-pr.json'), 'utf8'));
      assert.deepEqual(outcome, { issue: 2252, ok: true, pr: 2297 });
      const pushedRef = runGit(null, ['ls-remote', '--heads', remoteDir, 'agent/issue-2252'], {
        encoding: 'utf8',
      });
      assert.match(pushedRef, /refs\/heads\/agent\/issue-2252/);
    });
  });
});

describe('worker/report.sh trusted live Merge Queue handoff to stateless oc-bridge', () => {
  it('emits Bridge-compatible worker.pr_opened with live pr and head_sha, transitioning to In review cleanly', () => {
    withTempDir((dir) => {
      const binDir = path.join(dir, 'bin');
      const dlDir = path.join(dir, 'dl');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'review'), { recursive: true });
      fs.writeFileSync(
        path.join(dlDir, 'out', 'meta.json'),
        JSON.stringify({ issue: 2252, stage: 'infra', agentOk: false, judgeOk: false, exportOk: false }),
      );

      const gqlPayload = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, state: 'QUEUED', position: 5 }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(gqlPayload)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo "open"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [REPORT_SH], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: REPO_FULL,
          ISSUE: '2252',
          ATTEMPT: '17',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:2252:17',
          GITHUB_RUN_ID: '50581348846',
          WORKER_RES: 'success',
          PR_RES: 'skipped',
          REVIEW_RES: 'skipped',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlDir,
          ARTIFACT_DIR: path.join(dir, 'art'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const emitted = JSON.parse(res.stdout.trim());
      assert.deepEqual(emitted, {
        event: 'worker.pr_opened',
        issue: 2252,
        attempt: 17,
        idempotency_key: 'worker:2252:17',
        run_id: 50581348846,
        pr: 2297,
        head_sha: SAMPLE_SHA,
      });

      // Verify exact stateless oc-bridge parser + live-GitHub reconciliation: In review, zero retries!
      const parsed = parseStructuredReport(emitted, 2252);
      assert.ok(parsed, 'Bridge parseStructuredReport must accept emitted payload');
      assert.equal(parsed.event.type, 'worker.pr_opened');

      const now = 1_700_000_000_000;
      const snap = {
        issueNumber: 2252,
        nodeId: 'I_2252',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2252',
        projectStatus: 'In progress',
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: '<!-- harness-v3:dispatch {"target":"worker","issue":2252,"attempt":17,"model_tier":"primary","idempotency_key":"worker:2252:17"} -->',
            createdAtMs: now - 60_000,
          },
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:report ${JSON.stringify(emitted)} -->`,
            createdAtMs: now - 1000,
          },
        ],
        openPr: {
          prNumber: 2297,
          headRef: 'agent/issue-2252',
          headSha: SAMPLE_SHA,
          baseRef: 'main',
          isDraft: false,
          mergeable: 'MERGEABLE',
          autoMergeEnabled: true,
          inMergeQueue: true,
          updatedAtMs: now - 5000,
          reviews: [],
          checkRuns: [],
          comments: [],
        },
      };
      const plan = reconcileIssue(snap, { trigger: 'worker.pr_opened', killSwitch: false, nowMs: now });
      assert.equal(plan.desiredStatus, 'In review');
      assert.equal(
        plan.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
        false,
        'returning queued PR to In review must emit zero follow-up worker/pm dispatches',
      );
      assert.equal(
        plan.effects.some((e) => e.kind === 'set-project-status' && e.status === 'In review'),
        true,
      );
    });
  });

  it('posts a Merge Queue In-review summary comment when open-pr.sh skips push with reason=pr_queued', () => {
    withTempDir((dir) => {
      const binDir = path.join(dir, 'bin');
      const dlDir = path.join(dir, 'dl');
      const postedBodyFile = path.join(dir, 'posted-comment.txt');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'pr'), { recursive: true });
      fs.writeFileSync(
        path.join(dlDir, 'out', 'meta.json'),
        JSON.stringify({ issue: 2252, stage: 'export', agentOk: true, judgeOk: true, exportOk: true }),
      );
      fs.writeFileSync(
        path.join(dlDir, 'pr', 'open-pr.json'),
        JSON.stringify({
          issue: 2252,
          ok: false,
          skipped: true,
          reason: 'pr_queued',
          pr: 2297,
          head_sha: SAMPLE_SHA,
          mq_state: 'UNMERGEABLE',
        }),
      );

      const gqlPayload = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, state: 'UNMERGEABLE', position: 5 }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(gqlPayload)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252/comments"* ]]; then
  for arg in "$@"; do
    case "$arg" in
      body=*) printf '%s\\n' "\${arg#body=}" > ${JSON.stringify(postedBodyFile)} ;;
    esac
  done
  printf 'HTTP/2 201\\r\\n\\r\\n{"id":1}\\n'
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo "open"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [REPORT_SH], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: REPO_FULL,
          ISSUE: '2252',
          ATTEMPT: '18',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:2252:18',
          GITHUB_RUN_ID: '50584745596',
          WORKER_RES: 'success',
          PR_RES: 'success',
          REVIEW_RES: 'skipped',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlDir,
          ARTIFACT_DIR: path.join(dir, 'art'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '0',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const commentBody = fs.readFileSync(postedBodyFile, 'utf8');
      assert.match(commentBody, /^<!-- harness-v3:report \{"event":"worker\.pr_opened","issue":2252,"attempt":18,/);
      assert.match(commentBody, /"pr":2297,"head_sha":"b7cd3a1e95f1f67b90736daa615e5a5f64cde566"/);
      assert.match(
        commentBody,
        /already queued in Merge Queue \(state=UNMERGEABLE, position=5\); returning issue to In review/,
      );
    });
  });

  it('ignores ambient QUEUED_PR_* env vars and falls back to worker.failed(infra) when PR is not live-queued', () => {
    withTempDir((dir) => {
      const binDir = path.join(dir, 'bin');
      const dlDir = path.join(dir, 'dl');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(dlDir, 'out'), { recursive: true });
      fs.writeFileSync(
        path.join(dlDir, 'out', 'meta.json'),
        JSON.stringify({ issue: 2252, stage: 'infra', agentOk: false, judgeOk: false, exportOk: false }),
      );

      const notQueued = JSON.stringify(makeQueuedGraphqlPayload({ pr: 2297, queued: false }));
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(notQueued)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2252"* ]]; then
  echo "open"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [REPORT_SH], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: REPO_FULL,
          ISSUE: '2252',
          ATTEMPT: '17',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:2252:17',
          GITHUB_RUN_ID: '50581348846',
          WORKER_RES: 'success',
          PR_RES: 'skipped',
          REVIEW_RES: 'skipped',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlDir,
          ARTIFACT_DIR: path.join(dir, 'art'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
          QUEUED_PR_NUMBER: '9999',
          QUEUED_PR_SHA: SAMPLE_SHA,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const emitted = JSON.parse(res.stdout.trim());
      assert.equal(emitted.event, 'worker.failed');
      assert.equal(emitted.stage, 'infra');
    });
  });
});
