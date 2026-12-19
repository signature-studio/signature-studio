// spec/harness/run-worker-classifier.test.mjs
// run-worker.sh: CI E2E guidance in the worker prompt, and zero-commit classification
// (upstream error in the stderr tail -> stage=infra; dirty tree / empty report / deliberate stop -> agent with a
// stable category signature and a sanitized evidence excerpt)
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

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const H = path.join(REPO, 'tools', 'harness');
const LEGACY_CONSTANT_SIG = '96ce7f02cc0f70e5';

const FAKE_OPENCODE = `#!/usr/bin/env bash
set -euo pipefail
cat > "$CAPTURE"
case "$MODE" in
  commit) echo work > work.txt; git add work.txt; git commit -qm work; echo "worker report ok" ;;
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
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  git('config', 'commit.gpgsign', 'false');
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
      ...process.env,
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
    env: { ...process.env, RUNNER_TEMP: rt, ISSUE: '61', AGENT_OUTCOME: 'failure', GITHUB_ENV: '', GITHUB_PATH: '' },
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
      ...process.env,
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

test('run-worker.sh prompt points CI workers at E2E and plugin runs inside worker.yml', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const { res } = runWorker(ctx, 'commit');
    assert.equal(res.status, 0, res.stderr);
    const prompt = fs.readFileSync(path.join(ctx.tmp, 'prompt-seen.md'), 'utf8');
    assert.match(prompt, /inside GitHub Actions worker\.yml \(GITHUB_ACTIONS=true; L-009/);
    assert.match(prompt, /run `node tools\/e2e\/run\.mjs` and `tools\/plugin-run\/run\.mjs` here/);
    assert.match(fs.readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8'), /`L-009`.*`node tools\/e2e\/run\.mjs`/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only upstream errors in the stderr tail classify a zero-commit exit as stage=infra end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const up = runWorker(ctx, 'stderr');
    assert.equal(up.res.status, 1, up.res.stderr);
    assert.equal(up.meta.stage, 'infra');
    assert.equal(up.meta.zeroCommitInfra, true);
    assert.match(up.diag, /^run-worker: infra: upstream\/runner error in opencode stderr\n.*status 429 rate limit/);
    const upRep = reportFromOut(dir, up.out, 'stderr');
    assert.equal(upRep.report.stage, 'infra', 'must survive redact-output.sh + report.sh');
    assert.match(upRep.body, /status 429 rate limit/);

    // An old 429 followed by more output is not the final error: stays agent.
    const early = runWorker(ctx, 'stderr-early');
    assert.equal(early.meta.stage, 'agent');
    assert.equal(reportFromOut(dir, early.out, 'early').report.stage, 'agent');

    // prep.sh's pre-launch infra meta.json (no zeroCommitInfra marker) stays agent after a failed agent step.
    const prepOut = path.join(dir, 'prep-out');
    fs.mkdirSync(prepOut);
    fs.writeFileSync(path.join(prepOut, 'meta.json'), '{"issue":61,"stage":"infra"}\n');
    assert.equal(reportFromOut(dir, prepOut, 'prep').report.stage, 'agent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker-side zero-commit exits stay agent with stable category signatures and sanitized evidence for pm:decompose', () => {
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
      ['dirty', 'dirty', {}],
      ['empty', 'empty', {}],
      ['a', 'stop', { REPORT_SRC: path.join(dir, 'report-a.md') }],
      ['b', 'stop', { REPORT_SRC: path.join(dir, 'report-b.md') }],
    ]) {
      if (reports[name]) fs.writeFileSync(extra.REPORT_SRC, reports[name]);
      const { res, out, meta, diag } = runWorker(ctx, mode, extra);
      assert.equal(res.status, 1, res.stderr);
      assert.equal(meta.stage, 'agent', name);
      assert.ok(Buffer.byteLength(diag) < 600, `excerpt must stay compact: ${diag.length}`);
      seen[name] = { diag, ...reportFromOut(dir, out, name) };
      assert.equal(seen[name].report.stage, 'agent', name);
      assert.notEqual(seen[name].report.signature, LEGACY_CONSTANT_SIG);
      assert.doesNotMatch(seen[name].body, /ghp_A{20}|\/home\/runner/);
    }
    assert.match(
      seen.dirty.diag,
      /^run-worker: dirty working tree with zero new commits \(opencode exited 0\)\n1 uncommitted/,
    );
    assert.match(seen.empty.diag, /^run-worker: missing or empty report\.md with zero new commits/);
    assert.match(seen.a.diag, /## Blocked\nDPR-1 fails identically; premise false at <path>/);
    assert.doesNotMatch(seen.a.diag, /SHOULD_NOT_APPEAR|ignored tail/);
    assert.match(seen.b.diag, /NewStuff\.flp SIGABRT exit 134/);
    assert.match(seen.b.body, /NewStuff\.flp SIGABRT exit 134/);
    // Same category -> same signature (maxIdenticalFailures still halts); different categories differ.
    assert.equal(seen.a.report.signature, seen.b.report.signature);
    assert.equal(new Set(['dirty', 'empty', 'a'].map((k) => seen[k].report.signature)).size, 3);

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
