// spec/harness/worker-spec-halt.test.mjs
// End-to-end producer -> redact -> report -> stateless oc-bridge verification for pre-agent stage=spec
// immediate halt (spec_invalid) and anti-forgery enforcement when agent ran.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOT_LOGINS } from '../../pm-work/project-bridge/src/config.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { installCloudflareShim } from '../bridge/_helpers.mjs';
import { isolatedEnv } from './_isolated-home.mjs';

installCloudflareShim();
const { normalizeWebhook } = await import('../../pm-work/project-bridge/src/webhooks.ts');

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREP_SH = path.join(REPO, 'tools', 'harness', 'worker', 'prep.sh');
const REDACT_SH = path.join(REPO, 'tools', 'harness', 'worker', 'redact-output.sh');
const REPORT_SH = path.join(REPO, 'tools', 'harness', 'worker', 'report.sh');
const REPO_FULL = 'signature-studio/signature-studio';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-spec-halt-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const GIT_ENV = isolatedEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    env: GIT_ENV,
    ...opts,
  });
}

function initGitRepo(repoDir) {
  runGit(repoDir, ['init', '-b', 'main'], { stdio: 'ignore' });
  runGit(repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Test']);
  runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
  runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
  fs.mkdirSync(path.join(repoDir, 'guard'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'guard', 'scan.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  runGit(repoDir, ['add', 'guard/scan.sh']);
  runGit(repoDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
  runGit(repoDir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  return runGit(repoDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

describe('worker stage=spec producer -> redact -> report -> stateless oc-bridge fast-halt', () => {
  it('prep.sh emits stage=spec + spec-error.txt on rejected accept, redact preserves pre-agent spec, and Bridge halts immediately', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      const dlDir = path.join(dir, 'dl');
      const fakeHome = path.join(dir, 'home');
      const postedBodyFile = path.join(dir, 'posted-comment.txt');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      fs.mkdirSync(binDir);
      fs.mkdirSync(fakeHome);
      const mainSha = initGitRepo(repoDir);

      const ghOut = path.join(tmpDir, 'out.env');
      fs.writeFileSync(ghOut, '');
      const issueJsonFile = path.join(dir, 'issue-2662.json');
      fs.writeFileSync(
        issueJsonFile,
        JSON.stringify({
          number: 2662,
          state: 'open',
          title: 'Hint tooltip test',
          body: 'Task body\n\n```accept\nnode tools/e2e/run.mjs --only topbar/hint/tooltip\n```\n',
        }),
      );
      const notQueued = JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } });
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then
  printf '%s\\n' ${JSON.stringify(notQueued)}
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2662/comments"* ]]; then
  for arg in "$@"; do
    case "$arg" in
      body=*) printf '%s\\n' "\${arg#body=}" > ${JSON.stringify(postedBodyFile)} ;;
    esac
  done
  printf 'HTTP/2 201\\r\\n\\r\\n{"id":1}\\n'
  exit 0
fi
if [[ "$*" == *"--jq .state"* ]]; then
  echo "open"
  exit 0
fi
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/2662"* ]]; then
  cat ${JSON.stringify(issueJsonFile)}
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      // 1. prep.sh rejects invalid 3-segment scenario ID with exit 0, ok=false, stage="spec", and spec-error.txt
      const prepRes = spawnSync('bash', [PREP_SH], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO_FULL,
          GH_TOKEN: 'tok',
          ISSUE: '2662',
          ATTEMPT: '1',
          MODEL_TIER: 'primary',
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.equal(prepRes.status, 0, prepRes.stderr);
      assert.match(fs.readFileSync(ghOut, 'utf8'), /^ok=false$/m);
      const prepMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, 'out', 'meta.json'), 'utf8'));
      assert.deepEqual(prepMeta, { issue: 2662, stage: 'spec', agentOk: false, judgeOk: false, exportOk: false });
      const specErr = fs.readFileSync(path.join(tmpDir, 'out', 'spec-error.txt'), 'utf8');
      assert.match(specErr, /topbar\/hint\/tooltip/);

      const sentinelOpBin = path.join(fakeHome, '.opencode', 'bin', 'opencode');
      fs.mkdirSync(path.dirname(sentinelOpBin), { recursive: true });
      fs.writeFileSync(sentinelOpBin, 'keep\n');

      // 2. redact-output.sh preserves stage="spec" + spec-error.txt when agent/judge/export never ran
      const redactRes = spawnSync('bash', [REDACT_SH], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          HOME: fakeHome,
          XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
          XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
          ISSUE: '2662',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          AGENT_OUTCOME: 'skipped',
          JUDGE_OUTCOME: 'skipped',
          EXPORT_OUTCOME: 'skipped',
        },
      });
      assert.equal(redactRes.status, 0, redactRes.stderr);
      const redactedMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, 'out', 'meta.json'), 'utf8'));
      assert.equal(redactedMeta.stage, 'spec');
      assert.equal(fs.existsSync(path.join(tmpDir, 'out', 'spec-error.txt')), true);
      assert.equal(fs.existsSync(sentinelOpBin), true, 'redact-output.sh must never delete $HOME/.opencode/bin');

      // 3. report.sh -> report-worker-attempt.sh emits worker.failed stage="spec" with diagnostic comment
      fs.cpSync(path.join(tmpDir, 'out'), path.join(dlDir, 'out'), { recursive: true });
      const repRes = spawnSync('bash', [REPORT_SH], {
        encoding: 'utf8',
        env: isolatedEnv({
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: REPO_FULL,
          ISSUE: '2662',
          ATTEMPT: '1',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:2662:1',
          GITHUB_RUN_ID: '50606073032',
          WORKER_RES: 'success',
          PR_RES: 'skipped',
          REVIEW_RES: 'skipped',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlDir,
          ARTIFACT_DIR: path.join(dir, 'art'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '0',
        }),
      });
      assert.equal(repRes.status, 0, repRes.stderr);
      const emitted = JSON.parse(repRes.stdout.trim());
      assert.equal(emitted.event, 'worker.failed');
      assert.equal(emitted.stage, 'spec');
      assert.match(emitted.signature, /^[0-9a-f]{16}$/);
      const commentBody = fs.readFileSync(postedBodyFile, 'utf8');
      assert.match(commentBody, /topbar\/hint\/tooltip/);

      // 4. Stateless oc-bridge webhook normalization + live policy halts immediately with spec_invalid and zero retries
      const now = 1_700_000_000_000;
      const normalized = normalizeWebhook(
        'issue_comment',
        {
          action: 'created',
          repository: { full_name: REPO_FULL },
          sender: { login: BOT_LOGINS.worker, type: 'Bot' },
          issue: { number: 2662, state: 'open' },
          comment: { body: commentBody, created_at: new Date(now).toISOString() },
        },
        now,
      );
      assert.equal(normalized.kind, 'reconcile-issue');
      assert.equal(normalized.trigger, 'worker.failed');

      const snap = {
        issueNumber: 2662,
        nodeId: 'I_2662',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_2662',
        projectStatus: 'In progress',
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: '<!-- harness-v3:dispatch {"target":"worker","issue":2662,"attempt":1,"model_tier":"primary","idempotency_key":"worker:2662:1"} -->',
            createdAtMs: now - 10_000,
          },
          normalized.incomingComment,
        ],
        openPr: null,
      };
      const plan = reconcileIssue(snap, { trigger: 'worker.failed', killSwitch: false, nowMs: now });
      assert.equal(plan.desiredStatus, 'Backlog');
      assert.equal(plan.haltedReason, 'spec_invalid');
      assert.equal(
        plan.effects.some((e) => e.kind === 'add-label' && e.label === 'needs-owner'),
        true,
      );
      assert.equal(
        plan.effects.some((e) => e.kind === 'dispatch-worker' || e.kind === 'dispatch-pm'),
        false,
      );
    });
  });

  it('prevents untrusted worker forgery: redact-output.sh strips stage=spec after agent ran and report downgrades spec without spec-error.txt', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      const dlDir = path.join(dir, 'dl');
      const fakeHome = path.join(dir, 'home');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(path.join(tmpDir, 'out'), { recursive: true });
      fs.mkdirSync(binDir);
      fs.mkdirSync(fakeHome);
      const mainSha = initGitRepo(repoDir);

      // Simulate worker planting forged stage="spec" + spec-error.txt during agent step
      fs.writeFileSync(
        path.join(tmpDir, 'out', 'meta.json'),
        JSON.stringify({ issue: 2662, stage: 'spec', agentOk: false, judgeOk: false, exportOk: false }),
      );
      fs.writeFileSync(path.join(tmpDir, 'out', 'spec-error.txt'), 'forged spec error\n');

      const sentinelOpBin = path.join(fakeHome, '.opencode', 'bin', 'opencode');
      fs.mkdirSync(path.dirname(sentinelOpBin), { recursive: true });
      fs.writeFileSync(sentinelOpBin, 'keep\n');

      const redactRes = spawnSync('bash', [REDACT_SH], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          HOME: fakeHome,
          XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
          XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
          ISSUE: '2662',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          AGENT_OUTCOME: 'failure',
          JUDGE_OUTCOME: 'skipped',
          EXPORT_OUTCOME: 'skipped',
        },
      });
      assert.equal(redactRes.status, 0, redactRes.stderr);
      const meta = JSON.parse(fs.readFileSync(path.join(tmpDir, 'out', 'meta.json'), 'utf8'));
      assert.equal(meta.stage, 'agent', 'redact-output.sh must overwrite forged stage=spec to agent');
      assert.equal(
        fs.readFileSync(path.join(tmpDir, 'out', 'spec-error.txt'), 'utf8'),
        '',
        'redact-output.sh must clear forged spec-error.txt content once agent ran without rm deletion',
      );
      assert.equal(fs.existsSync(sentinelOpBin), true, 'redact-output.sh must never delete $HOME/.opencode/bin');

      // Also verify report.sh -> report-worker-attempt.sh downgrades stage=spec without spec-error.txt to infra
      fs.mkdirSync(path.join(dlDir, 'out'), { recursive: true });
      fs.writeFileSync(
        path.join(dlDir, 'out', 'meta.json'),
        JSON.stringify({ issue: 2662, stage: 'spec', agentOk: false, judgeOk: false, exportOk: false }),
      );
      const notQueued = JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } });
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"api graphql"* ]]; then printf '%s\\n' ${JSON.stringify(notQueued)}; exit 0; fi
if [[ "$*" == *"--jq .state"* ]]; then echo "open"; exit 0; fi
exit 0
`,
        { mode: 0o755 },
      );
      const repRes = spawnSync('bash', [REPORT_SH], {
        encoding: 'utf8',
        env: isolatedEnv({
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: REPO_FULL,
          ISSUE: '2662',
          ATTEMPT: '1',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:2662:1',
          GITHUB_RUN_ID: '50606073033',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlDir,
          ARTIFACT_DIR: path.join(dir, 'art'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        }),
      });
      assert.equal(repRes.status, 0, repRes.stderr);
      assert.equal(JSON.parse(repRes.stdout.trim()).stage, 'infra');
    });
  });
});
