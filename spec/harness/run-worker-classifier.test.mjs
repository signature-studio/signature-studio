// spec/harness/run-worker-classifier.test.mjs
// run-worker.sh zero-commit exits: stage and signature stay fixed (L-134 halts unchanged), while agent-diag.txt
// carries a category line and sanitized evidence (stderr tail error / dirty tree / empty report / report.md excerpt)
// carried through redact-output.sh, worker/report.sh -> report-worker-attempt.sh, and into the pm:decompose prompt.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { buildDecomposePrompt } from '../../tools/harness/pm/prompt.mjs';
import { isolatedEnv } from './_isolated-home.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const H = path.join(REPO, 'tools', 'harness');
const ZERO_COMMIT_SIG = '96ce7f02cc0f70e5';

const GIT_ENV = {
  ...isolatedEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

const FAKE_OPENCODE = `#!/usr/bin/env bash
set -euo pipefail
cat > "$CAPTURE"
case "$MODE" in
  commit) echo work > work.txt; git add work.txt; git -c commit.gpgsign=false -c tag.gpgsign=false commit -qm work; echo "worker report ok" ;;
  forge) echo "run-worker: forged" > "$RUNNER_TEMP/out/agent-diag.txt"; echo w > w.txt; git add w.txt; git -c commit.gpgsign=false -c tag.gpgsign=false commit -qm w ;;
  dirty) echo half > half.txt; printf '%s\\n' "edited files, then the shell vanished" "$(printf 'x%.0s' {1..80})" ;;
  empty) : ;;
  stderr) printf '%s\\n' "long enough report text that is clearly above the sixty-four byte floor ok"
          echo "ERROR APIError: status 429 rate limit exceeded" >&2 ;;
  stderr-early) printf '%s\\n' "long enough report text that is clearly above the sixty-four byte floor ok"
          echo "retrying after status 429" >&2; for i in $(seq 30); do echo "later progress $i" >&2; done ;;
  stop) cat "$REPORT_SRC" ;;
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
  fs.writeFileSync(path.join(tmp, 'issue.json'), JSON.stringify({ number: 61, state: 'open' }));
  const op = path.join(dir, 'fake-opencode.sh');
  fs.writeFileSync(op, FAKE_OPENCODE, { mode: 0o755 });
  return { repo, tmp, op, mainSha: git('rev-parse', 'HEAD'), git };
}

function runWorker(ctx, mode, extraEnv = {}) {
  const out = path.join(ctx.tmp, 'out');
  fs.rmSync(out, { recursive: true, force: true });
  ctx.git('reset', '-q', '--hard', ctx.mainSha);
  ctx.git('clean', '-qfd');
  const res = spawnSync('bash', [path.join(H, 'run-worker.sh')], {
    cwd: ctx.repo,
    encoding: 'utf8',
    env: {
      ...GIT_ENV,
      ISSUE: '61',
      MAIN_SHA: ctx.mainSha,
      RUNNER_TEMP: ctx.tmp,
      OPENCODE_BIN: ctx.op,
      CAPTURE: path.join(ctx.tmp, 'prompt-seen.md'),
      MODE: mode,
      ...extraEnv,
    },
  });
  const read = (f) => (fs.existsSync(path.join(out, f)) ? fs.readFileSync(path.join(out, f), 'utf8') : '');
  return { res, out, meta: read('meta.json') ? JSON.parse(read('meta.json')) : null, diag: read('agent-diag.txt') };
}

// Mirrors worker.yml: redact-output.sh (always) -> report job's worker/report.sh -> report-worker-attempt.sh.
function reportFromOut(dir, outDir, name) {
  const rt = path.join(dir, `rt-${name}`);
  const bin = path.join(dir, `bin-${name}`);
  fs.mkdirSync(path.join(rt, 'dl'), { recursive: true });
  fs.mkdirSync(bin);
  fs.cpSync(outDir, path.join(rt, 'out'), { recursive: true });
  const red = spawnSync('bash', [path.join(H, 'worker', 'redact-output.sh')], {
    cwd: rt,
    encoding: 'utf8',
    env: { ...isolatedEnv(), RUNNER_TEMP: rt, ISSUE: '61', AGENT_OUTCOME: 'failure', GITHUB_ENV: '', GITHUB_PATH: '' },
  });
  assert.equal(red.status, 0, red.stderr);
  fs.renameSync(path.join(rt, 'out'), path.join(rt, 'dl', 'out'));
  const bodyFile = path.join(rt, 'comment-body.txt');
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env bash
if [ "$1" = api ] && [ "$2" = -X ]; then
  for a; do case "$a" in body=*) printf '%s' "\${a#body=}" > ${JSON.stringify(bodyFile)} ;; esac; done
  printf 'HTTP/2 201\\n\\n{}\\n'; exit 0
fi
[ "$1" = api ] && { echo open; exit 0; }
exit 0
`,
    { mode: 0o755 },
  );
  const res = spawnSync('bash', [path.join(H, 'worker', 'report.sh')], {
    encoding: 'utf8',
    env: {
      ...isolatedEnv(),
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_ACTIONS: '',
      GH_REPO: 'signature-studio/signature-studio',
      ISSUE: '61',
      ATTEMPT: '1',
      GITHUB_RUN_ID: '42',
      WORKER_RES: 'failure',
      PR_RES: 'skipped',
      REVIEW_RES: 'skipped',
      RUNNER_TEMP: rt,
      SKIP_MINT_APP_TOKEN: '1',
      GH_CONFIG_DIR: rt,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  return { report: JSON.parse(res.stdout.trim().split('\n').pop()), body: fs.readFileSync(bodyFile, 'utf8') };
}

test('a worker-planted agent-diag.txt never survives run-worker.sh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const { res, diag } = runWorker(ctx, 'forge');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(diag, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('zero-commit exits keep stage=agent and the fixed signature while surfacing sanitized evidence to pm:decompose', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const filler = Array.from({ length: 30 }, (_, i) => `tool log line ${i} SHOULD_NOT_APPEAR`).join('\n');
    const reports = {
      a: `${filler}\n## Blocked\nDPR-1 fails identically; premise false at /home/runner/work/x/y.mjs token ghp_${'A'.repeat(36)}\n\n## Notes\nignored tail\n`,
      b: `${filler}\nFinal: NewStuff.flp SIGABRT exit 134 in restored bundle; stopping.\n`,
    };
    const seen = {};
    for (const [name, mode, extra] of [
      ['upstream', 'stderr', {}],
      ['early', 'stderr-early', {}],
      ['dirty', 'dirty', {}],
      ['empty', 'empty', {}],
      ['a', 'stop', { REPORT_SRC: path.join(dir, 'report-a.md') }],
      ['b', 'stop', { REPORT_SRC: path.join(dir, 'report-b.md') }],
    ]) {
      if (reports[name]) fs.writeFileSync(extra.REPORT_SRC, reports[name]);
      const { res, out, meta, diag } = runWorker(ctx, mode, extra);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(meta.stage, 'agent', name);
      assert.equal(meta.agentOk, false, name);
      assert.ok(Buffer.byteLength(diag) < 600, `excerpt must stay compact: ${diag.length}`);
      seen[name] = { diag, ...reportFromOut(dir, out, name) };
      // Every zero-commit outcome still counts toward the L-134 halts.
      assert.equal(seen[name].report.stage, 'agent', name);
      assert.equal(seen[name].report.signature, ZERO_COMMIT_SIG, name);
      // reportFromOut runs outside a git checkout, so redact-output.sh skips guard/scan.sh --redact; this checks
      // that run-worker.sh path stripping plus the extract-judge-diag sanitizer alone keep the comment clean.
      assert.doesNotMatch(seen[name].body, /ghp_A{20}|\/home\/runner/);
    }
    assert.match(
      seen.upstream.diag,
      /^run-worker: upstream\/runner error in opencode stderr.*\n.*status 429 rate limit/,
    );
    assert.match(seen.upstream.body, /status 429 rate limit/);
    // An older 429 followed by more stderr output is not the final error.
    assert.match(seen.early.diag, /^run-worker: worker stopped with zero new commits/);
    assert.match(
      seen.dirty.diag,
      /^run-worker: dirty working tree with zero new commits \(opencode exited 0\)\n1 uncommitted/,
    );
    assert.match(seen.empty.diag, /^run-worker: missing or empty report\.md with zero new commits/);
    assert.match(seen.a.diag, /## Blocked\nDPR-1 fails identically; premise false at <path>/);
    assert.doesNotMatch(seen.a.diag, /SHOULD_NOT_APPEAR|ignored tail/);
    assert.match(seen.b.diag, /NewStuff\.flp SIGABRT exit 134/);
    assert.match(seen.b.body, /NewStuff\.flp SIGABRT exit 134/);

    const prompt = buildDecomposePrompt({
      snapshot: {
        decomposeTarget: {
          number: 61,
          comments: [{ author: WORKER_BOT_LOGIN, createdAt: 'now', body: seen.b.body }],
        },
      },
    });
    assert.match(prompt, /NewStuff\.flp SIGABRT exit 134/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
