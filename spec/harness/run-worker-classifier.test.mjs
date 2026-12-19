// spec/harness/run-worker-classifier.test.mjs
// run-worker.sh: CI E2E authorization in the worker prompt, and zero-commit classification
// (dirty tree / empty report / upstream stderr -> stage=infra; intentional stop -> distinct sanitized report excerpt)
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

test('run-worker.sh prompt explicitly authorizes CI E2E and plugin runs inside worker.yml', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const { res } = runWorker(ctx, 'commit');
    assert.equal(res.status, 0, res.stderr);
    const prompt = fs.readFileSync(path.join(ctx.tmp, 'prompt-seen.md'), 'utf8');
    assert.match(prompt, /GITHUB_ACTIONS=true/);
    assert.match(
      prompt,
      /authorized and expected to run `node tools\/e2e\/run\.mjs` and `tools\/plugin-run\/run\.mjs`/,
    );
    assert.match(prompt, /Never refuse or skip them citing L-112\/L-132/);
    assert.match(
      fs.readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8'),
      /GITHUB_ACTIONS=true.*node tools\/e2e\/run\.mjs/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('zero-commit crashes (dirty tree, empty report, upstream stderr) classify as stage=infra end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const cases = [
      ['dirty', /infra: dirty working tree with zero new commits \(1 paths/],
      ['empty', /infra: missing or empty report\.md/],
      ['stderr', /infra: upstream\/shell error in stderr: .*429 rate limit/],
    ];
    for (const [mode, re] of cases) {
      const { res, out, meta, diag } = runWorker(ctx, mode);
      assert.equal(res.status, 1, `${mode}: ${res.stderr}`);
      assert.equal(meta.stage, 'infra', mode);
      assert.match(diag, re, mode);
      const { report, body } = reportFromOut(dir, out, mode);
      assert.equal(report.event, 'worker.failed');
      assert.equal(report.stage, 'infra', `${mode} must survive redact-output.sh + report.sh`);
      assert.notEqual(report.signature, LEGACY_CONSTANT_SIG);
      assert.match(body, re, mode);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('intentional stops with clean tree surface distinct sanitized report excerpts and signatures to pm:decompose', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-cls-'));
  try {
    const ctx = setupRepo(dir);
    const filler = Array.from({ length: 30 }, (_, i) => `tool log line ${i} SHOULD_NOT_APPEAR`).join('\n');
    const reports = {
      a: `${filler}\n## Blocked\nDPR-1 fails identically; premise false at /home/runner/work/x/y.mjs token ghp_${'A'.repeat(36)}\n\n## Notes\nignored tail\n`,
      b: `${filler}\nFinal: NewStuff.flp SIGABRT exit 134 in restored bundle; stopping.\n`,
    };
    const seen = {};
    for (const [name, text] of Object.entries(reports)) {
      const src = path.join(dir, `report-${name}.md`);
      fs.writeFileSync(src, text);
      const { res, out, meta, diag } = runWorker(ctx, 'stop', { REPORT_SRC: src });
      assert.equal(res.status, 1, res.stderr);
      assert.equal(meta.stage, 'agent');
      assert.ok(Buffer.byteLength(diag) < 600, `excerpt must stay compact: ${diag.length}`);
      assert.doesNotMatch(diag, /\/home\/runner/);
      seen[name] = { diag, ...reportFromOut(dir, out, name) };
      assert.equal(seen[name].report.stage, 'agent');
      assert.notEqual(seen[name].report.signature, LEGACY_CONSTANT_SIG);
      assert.doesNotMatch(seen[name].body, /ghp_A{20}|\/home\/runner/);
    }
    assert.match(seen.a.diag, /## Blocked\nDPR-1 fails identically; premise false at <path>/);
    assert.doesNotMatch(seen.a.diag, /SHOULD_NOT_APPEAR|ignored tail/);
    assert.match(seen.b.diag, /NewStuff\.flp SIGABRT exit 134/);
    assert.notEqual(seen.a.report.signature, seen.b.report.signature);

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
