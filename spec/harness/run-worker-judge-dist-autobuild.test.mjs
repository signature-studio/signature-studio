// spec/harness/run-worker-judge-dist-autobuild.test.mjs
// Verifies tools/harness/run-worker-judge.sh automatically builds app/dist before E2E accept runs
// when app/dist is missing or app/ has committed/uncommitted changes, logs to judge.txt without
// clobbering guard/judge.sh output, skips redundant builds, and stays strictly L-138 compliant (exit 0).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './_isolated-home.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REAL_JUDGE_SH = path.join(REPO, 'tools', 'harness', 'run-worker-judge.sh');
const REAL_TASK_ACCEPT = path.join(REPO, 'tools', 'harness', 'task-accept.mjs');
const REAL_BUNDLE_KEY_SH = path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh');

const GIT_ENV = {
  ...isolatedEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

function setupFixture(dir) {
  const trusted = path.join(dir, 'trusted');
  const harnessDir = path.join(trusted, 'tools', 'harness');
  const guardDir = path.join(trusted, 'guard');
  const binDir = path.join(dir, 'bin');
  const repo = path.join(dir, 'repo');

  fs.mkdirSync(harnessDir, { recursive: true });
  fs.mkdirSync(guardDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(repo, 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'lift'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tools', 'e2e', 'scenarios', 'topbar'), { recursive: true });

  fs.copyFileSync(REAL_JUDGE_SH, path.join(harnessDir, 'run-worker-judge.sh'));
  fs.chmodSync(path.join(harnessDir, 'run-worker-judge.sh'), 0o755);
  fs.copyFileSync(REAL_TASK_ACCEPT, path.join(harnessDir, 'task-accept.mjs'));
  fs.copyFileSync(REAL_BUNDLE_KEY_SH, path.join(harnessDir, 'bundle-cache-key.sh'));
  fs.chmodSync(path.join(harnessDir, 'bundle-cache-key.sh'), 0o755);

  fs.writeFileSync(
    path.join(harnessDir, 'diff-review.mjs'),
    'process.stdout.write("## Harness V3 Independent Diff Review: PASS\\n");\n',
  );
  fs.writeFileSync(
    path.join(guardDir, 'judge.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'guard-judge: invoked dist=%s content=%s\\n' \\
  "$([ -f app/dist/index.html ] && echo yes || echo no)" \\
  "$([ -f app/dist/index.html ] && cat app/dist/index.html || echo none)"
[ -n "\${JUDGE_MARKER:-}" ] && echo invoked > "$JUDGE_MARKER"
`,
    { mode: 0o755 },
  );

  // Fake npm binary invoked via ACCEPT_PATH; verifies GITHUB_OUTPUT / TRUSTED_GITHUB_OUTPUT scrubbing.
  fs.writeFileSync(
    path.join(binDir, 'npm'),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$NPM_CALL_LOG"
printf 'gh_out=%s trusted_gh_out=%s\\n' "\${GITHUB_OUTPUT:-}" "\${TRUSTED_GITHUB_OUTPUT:-}" >> "$NPM_ENV_LOG"
if [ "\${FAKE_NPM_FAIL:-0}" = "1" ]; then
  echo "src/main.ts(10,5): error TS2322: Type 'string' is not assignable to type 'number'." >&2
  exit 2
fi
mkdir -p app/dist
printf 'built-fresh' > app/dist/index.html
echo "vite build ok"
`,
    { mode: 0o755 },
  );

  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.writeFileSync(path.join(repo, 'app', 'package.json'), '{"name":"test-app","scripts":{"build":"vite build"}}\n');
  fs.writeFileSync(path.join(repo, 'app', 'src', 'main.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(repo, 'lift', 'stub.c'), 'int v = 1;\n');
  fs.writeFileSync(path.join(repo, 'tools', 'e2e', 'run.mjs'), 'export {};\n');
  fs.writeFileSync(
    path.join(repo, 'tools', 'e2e', 'scenarios', 'topbar', 'sample.mjs'),
    "export default { id: 'topbar/sample' };\n",
  );

  const git = (...args) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd: repo,
      encoding: 'utf8',
      env: GIT_ENV,
    }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  const baseBundleKey = execFileSync('bash', [path.join(harnessDir, 'bundle-cache-key.sh'), '--root', repo], {
    encoding: 'utf8',
  }).trim();

  return {
    trusted,
    judgeSh: path.join(harnessDir, 'run-worker-judge.sh'),
    binDir,
    repo,
    baseSha,
    baseBundleKey,
    git,
  };
}

function runJudge(fx, dir, { name, accept, extraEnv = {} }) {
  const caseDir = path.join(dir, `case-${name}`);
  const outDir = path.join(caseDir, 'out');
  const specFile = path.join(caseDir, 'spec.md');
  const acceptFile = path.join(caseDir, 'accept.txt');
  const ghOut = path.join(caseDir, 'gh-out.txt');
  const npmCallLog = path.join(caseDir, 'npm-calls.log');
  const npmEnvLog = path.join(caseDir, 'npm-env.log');
  const judgeMarker = path.join(caseDir, 'guard-judge.marker');
  fs.mkdirSync(caseDir, { recursive: true });
  fs.writeFileSync(specFile, '# Task\n');
  fs.writeFileSync(acceptFile, `accept: ${accept}\n`);
  fs.writeFileSync(ghOut, '');

  const res = spawnSync('bash', [fx.judgeSh, fx.baseSha, specFile, acceptFile, outDir, 'agent/issue-2380'], {
    cwd: fx.repo,
    encoding: 'utf8',
    env: {
      ...GIT_ENV,
      TRUSTED_GITHUB_OUTPUT: ghOut,
      GITHUB_OUTPUT: ghOut,
      LAYER: 'app',
      RESTORED_BUNDLE_KEY: fx.baseBundleKey,
      ACCEPT_PATH: `${fx.binDir}:${process.env.PATH ?? ''}`,
      NPM_CALL_LOG: npmCallLog,
      NPM_ENV_LOG: npmEnvLog,
      JUDGE_MARKER: judgeMarker,
      ...extraEnv,
    },
  });

  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
  const npmCalls = read(npmCallLog)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return {
    res,
    ghOut: read(ghOut),
    judgeLog: read(path.join(outDir, 'judge.txt')),
    meta: read(path.join(outDir, 'meta.json')) ? JSON.parse(read(path.join(outDir, 'meta.json'))) : null,
    npmCalls,
    npmEnv: read(npmEnvLog),
    guardJudgeRan: fs.existsSync(judgeMarker),
  };
}

test('run-worker-judge.sh auto-builds app/dist when E2E accept runs and app/dist is missing or app/ changed', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-judge-dist-'));
  try {
    const fx = setupFixture(tmp);

    // 1. Missing app/dist + direct E2E accept -> auto-builds app/dist before guard/judge.sh.
    const r1 = runJudge(fx, tmp, {
      name: 'missing-dist',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(r1.res.status, 0, r1.res.stderr);
    assert.match(r1.ghOut, /^ok=true$/m);
    assert.equal(r1.meta?.judgeOk, true);
    assert.deepEqual(r1.npmCalls, ['--prefix app run build']);
    assert.match(r1.npmEnv, /^gh_out= trusted_gh_out=$/m);
    assert.match(r1.judgeLog, /auto-building app\/dist \(app\/dist missing\): npm --prefix app run build/);
    assert.match(r1.judgeLog, /vite build ok/);
    assert.match(r1.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);

    // 2. Existing app/dist + unchanged app/ -> skips redundant auto-build.
    const r2 = runJudge(fx, tmp, {
      name: 'fresh-dist-skip',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(r2.res.status, 0, r2.res.stderr);
    assert.equal(r2.meta?.judgeOk, true);
    assert.deepEqual(r2.npmCalls, []);
    assert.match(r2.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);

    // 3. Existing stale app/dist + uncommitted app/ change -> rebuilds app/dist.
    fs.writeFileSync(path.join(fx.repo, 'app', 'dist', 'index.html'), 'stale-dist');
    fs.writeFileSync(path.join(fx.repo, 'app', 'src', 'main.ts'), 'export const v = 2;\n');
    const r3 = runJudge(fx, tmp, {
      name: 'uncommitted-app-diff',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(r3.res.status, 0, r3.res.stderr);
    assert.deepEqual(r3.npmCalls, ['--prefix app run build']);
    assert.match(r3.judgeLog, /auto-building app\/dist \(app\/ has uncommitted changes\)/);
    assert.match(r3.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);

    // 4. Existing stale app/dist + committed app/ diff vs base -> rebuilds app/dist.
    fx.git('add', 'app/src/main.ts');
    fx.git('commit', '-qm', 'update app');
    fs.writeFileSync(path.join(fx.repo, 'app', 'dist', 'index.html'), 'stale-committed');
    const r4 = runJudge(fx, tmp, {
      name: 'committed-app-diff',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(r4.res.status, 0, r4.res.stderr);
    assert.equal(r4.meta?.judgeOk, true);
    assert.deepEqual(r4.npmCalls, ['--prefix app run build']);
    assert.match(r4.judgeLog, /auto-building app\/dist \(app\/ changed vs base\)/);
    assert.match(r4.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);

    // 5. `cd tools/e2e && node run.mjs ...` with missing app/dist also triggers auto-build.
    fs.rmSync(path.join(fx.repo, 'app', 'dist'), { recursive: true, force: true });
    const r5 = runJudge(fx, tmp, {
      name: 'cd-e2e-missing-dist',
      accept: 'cd tools/e2e && node run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(r5.res.status, 0, r5.res.stderr);
    assert.deepEqual(r5.npmCalls, ['--prefix app run build']);
    assert.match(r5.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('run-worker-judge.sh skips auto-build for non-E2E accepts or when accept already builds app before E2E, but still builds if build appears after E2E', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-judge-dist-skip-'));
  try {
    const fx = setupFixture(tmp);

    // Non-E2E accept with missing app/dist -> no auto-build.
    const rNonE2e = runJudge(fx, tmp, {
      name: 'non-e2e',
      accept: 'npm --prefix app test',
    });
    assert.equal(rNonE2e.res.status, 0, rNonE2e.res.stderr);
    assert.deepEqual(rNonE2e.npmCalls, []);

    // Accept already builds app BEFORE tools/e2e/run.mjs -> skip duplicate pre-build.
    const rAlreadyBuilds = runJudge(fx, tmp, {
      name: 'already-builds',
      accept: 'npm --prefix app run build && node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
    });
    assert.equal(rAlreadyBuilds.res.status, 0, rAlreadyBuilds.res.stderr);
    assert.deepEqual(rAlreadyBuilds.npmCalls, []);

    // Accept builds app AFTER tools/e2e/run.mjs -> still auto-builds before guard/judge.sh.
    const rBuildsAfter = runJudge(fx, tmp, {
      name: 'builds-after',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1 && npm --prefix app run build',
    });
    assert.equal(rBuildsAfter.res.status, 0, rBuildsAfter.res.stderr);
    assert.deepEqual(rBuildsAfter.npmCalls, ['--prefix app run build']);
    assert.match(rBuildsAfter.judgeLog, /guard-judge: invoked dist=yes content=built-fresh/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('run-worker-judge.sh auto-build failure stays L-138 compliant (exit 0 + ok=false + judgeOk=false + logged to judge.txt)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-judge-dist-fail-'));
  try {
    const fx = setupFixture(tmp);

    const rFail = runJudge(fx, tmp, {
      name: 'build-fail',
      accept: 'node tools/e2e/run.mjs --only topbar/sample --displays 4k-dpr1',
      extraEnv: { FAKE_NPM_FAIL: '1' },
    });
    assert.equal(rFail.res.status, 0, `expected L-138 exit 0, got ${rFail.res.status}: ${rFail.res.stderr}`);
    assert.match(rFail.ghOut, /^ok=false$/m);
    assert.equal(rFail.meta?.judgeOk, false);
    assert.equal(rFail.guardJudgeRan, false, 'guard/judge.sh must not run after auto-build fails');
    assert.match(rFail.judgeLog, /error TS2322/);
    assert.match(rFail.judgeLog, /judge: app\/dist auto-build failed \(rc=2\)/);
    assert.match(rFail.res.stderr, /auto-build app\/dist failed \(rc=2\)/);

    // Static L-138 check directly on tools/harness/run-worker-judge.sh.
    const srcLines = fs.readFileSync(REAL_JUDGE_SH, 'utf8').split('\n');
    const explicitExitRe = /\bexit\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)/;
    const explicitReturnRe = /\breturn\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)/;
    for (let i = 0; i < srcLines.length; i += 1) {
      const trimmed = srcLines[i].trim();
      if (trimmed.startsWith('#')) continue;
      assert.equal(explicitExitRe.test(srcLines[i]), false, `L-138 non-zero exit at line ${i + 1}: ${trimmed}`);
      assert.equal(explicitReturnRe.test(srcLines[i]), false, `L-138 non-zero return at line ${i + 1}: ${trimmed}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
