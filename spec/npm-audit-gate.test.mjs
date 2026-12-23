import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_PARAMETERS: "'commit.gpgsign=false' 'tag.gpgSign=false'",
};

function runGit(cwd, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
  }).trim();
}

function writeFakeNpm(binDir, { auditCallsLog, auditEnvLog, auditScriptBody }) {
  fs.writeFileSync(
    path.join(binDir, 'npm'),
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "audit" ]; then
  printf '%s\\n' "$*" >> ${JSON.stringify(auditCallsLog)}
  printf 'GO=%s|GE=%s|GP=%s|GS=%s\\n' "\${GITHUB_OUTPUT:-}" "\${GITHUB_ENV:-}" "\${GITHUB_PATH:-}" "\${GITHUB_STEP_SUMMARY:-}" >> ${JSON.stringify(auditEnvLog)}
${auditScriptBody}
fi
exit 0
`,
    { mode: 0o755 },
  );
}

function createTier0Fixture(tmp) {
  const originBare = path.join(tmp, 'origin.git');
  const workRepo = path.join(tmp, 'work');
  const rt = path.join(tmp, 'rt');
  const binDir = path.join(tmp, 'bin');
  for (const d of [workRepo, rt, binDir]) fs.mkdirSync(d, { recursive: true });

  runGit(tmp, 'init', '--bare', '-q', originBare);
  runGit(originBare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  runGit(workRepo, 'init', '-q', '-b', 'main');
  runGit(workRepo, 'remote', 'add', 'origin', originBare);
  runGit(workRepo, 'config', 'user.name', 'test');
  runGit(workRepo, 'config', 'user.email', 'test@example.invalid');

  for (const d of [
    'app/src',
    'app/node_modules/.bin',
    'pm-work/project-bridge/src',
    'tools/e2e/test',
    'tools/harness',
    'guard',
    'spec/ci',
    'lift',
  ]) {
    fs.mkdirSync(path.join(workRepo, d), { recursive: true });
  }

  for (const pkg of ['app', 'pm-work/project-bridge', 'tools/e2e']) {
    fs.writeFileSync(path.join(workRepo, pkg, 'package.json'), `{"name":"${pkg}","version":"1.0.0"}\n`);
    fs.writeFileSync(path.join(workRepo, pkg, 'package-lock.json'), '{"lockfileVersion":3}\n');
  }
  fs.writeFileSync(path.join(workRepo, 'app/src/main.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(workRepo, 'pm-work/project-bridge/src/index.ts'), 'export const y = 1;\n');
  fs.writeFileSync(path.join(workRepo, 'tools/e2e/run.mjs'), 'export const z = 1;\n');
  fs.writeFileSync(path.join(workRepo, 'lift/Cargo.lock'), 'version = 4\n');

  for (const rel of ['tools/harness/run-tier0.sh', 'tools/harness/run-dependabot-tier0.sh']) {
    fs.copyFileSync(path.join(repo, rel), path.join(workRepo, rel));
  }
  for (const sh of ['guard/scan.sh', 'guard/flags.sh', 'guard/deploy-lint.sh', 'app/node_modules/.bin/oxlint', 'app/node_modules/.bin/oxfmt']) {
    fs.writeFileSync(path.join(workRepo, sh), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  }
  for (const mj of ['spec/ci/guard.test.mjs', 'spec/ci/workflows.test.mjs', 'spec/ci/ledger.test.mjs', 'spec/stub.test.mjs']) {
    fs.writeFileSync(path.join(workRepo, mj), "import test from 'node:test';\ntest('ok', () => {});\n");
  }
  fs.writeFileSync(path.join(workRepo, 'tools/harness/diff-review.mjs'), 'process.exit(0);\n');

  runGit(workRepo, 'add', '-A');
  runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'base');
  runGit(workRepo, 'push', '-q', 'origin', 'main');
  runGit(workRepo, 'fetch', '-q', 'origin', 'main');
  const baseSha = runGit(workRepo, 'rev-parse', 'HEAD');

  return { originBare, workRepo, rt, binDir, baseSha };
}

function readLogLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  return raw ? raw.split('\n') : [];
}

function compareSemver(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(v));
    assert.ok(m, `unparseable semver: ${v}`);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''];
  };
  const [a0, a1, a2, aPre] = parse(a);
  const [b0, b1, b2, bPre] = parse(b);
  for (const [da, db] of [
    [a0, b0],
    [a1, b1],
    [a2, b2],
  ]) {
    if (da !== db) return da - db;
  }
  if (aPre === bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  return aPre < bPre ? -1 : 1;
}

test('C-21: run-tier0.sh skips npm audit on unrelated diffs and audits only touched package*.json dirs across PR/push/merge_group', () => {
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-npm-audit-scope-'));
  try {
    const { workRepo, rt, binDir, baseSha } = createTier0Fixture(tmp);
    const auditCallsLog = path.join(rt, 'audit-calls.log');
    const auditEnvLog = path.join(rt, 'audit-env.log');
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: 'echo "found 0 vulnerabilities"\nexit 0',
    });

    const ghOut = path.join(rt, 'github_output');
    const prEventPath = path.join(rt, 'pr-event.json');
    fs.writeFileSync(prEventPath, JSON.stringify({ pull_request: { user: { login: 'pycabbage' }, title: 't', body: '' } }));

    const runTier0 = (extraEnv) => {
      fs.rmSync(auditCallsLog, { force: true });
      fs.rmSync(auditEnvLog, { force: true });
      fs.writeFileSync(ghOut, '');
      return spawnSync('bash', ['tools/harness/run-tier0.sh'], {
        cwd: workRepo,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          RUNNER_TEMP: rt,
          GITHUB_OUTPUT: ghOut,
          GITHUB_ENV: path.join(rt, 'gh_env'),
          GITHUB_PATH: path.join(rt, 'gh_path'),
          GITHUB_STEP_SUMMARY: path.join(rt, 'gh_summary'),
          ...extraEnv,
        },
      });
    };

    // 1. Unrelated code edits across all 3 packages -> 0 npm audit calls on pull_request, push, merge_group
    runGit(workRepo, 'checkout', '-q', '-B', 'unrelated', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'app/src/main.ts'), 'export const x = 2;\n');
    fs.writeFileSync(path.join(workRepo, 'pm-work/project-bridge/src/index.ts'), 'export const y = 2;\n');
    fs.writeFileSync(path.join(workRepo, 'tools/e2e/run.mjs'), 'export const z = 2;\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'code only');
    const unrelatedSha = runGit(workRepo, 'rev-parse', 'HEAD');

    const prUnrelated = runTier0({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: prEventPath,
      GITHUB_SHA: unrelatedSha,
    });
    assert.equal(prUnrelated.status, 0, prUnrelated.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), []);

    const pushEventPath = path.join(rt, 'push-event.json');
    fs.writeFileSync(pushEventPath, JSON.stringify({ before: baseSha }));
    const pushUnrelated = runTier0({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: pushEventPath,
      GITHUB_SHA: unrelatedSha,
    });
    assert.equal(pushUnrelated.status, 0, pushUnrelated.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), []);

    // 2. Touching ONLY pm-work/project-bridge/package-lock.json (where app_or_harness_changed=false) still audits project-bridge with scrubbed env
    runGit(workRepo, 'checkout', '-q', '-B', 'bridge-lock', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'pm-work/project-bridge/package-lock.json'), '{"lockfileVersion":3,"rev":2}\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump bridge lock');
    const bridgeSha = runGit(workRepo, 'rev-parse', 'HEAD');

    const prBridge = runTier0({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: prEventPath,
      GITHUB_SHA: bridgeSha,
    });
    assert.equal(prBridge.status, 0, prBridge.stderr);
    assert.match(fs.readFileSync(ghOut, 'utf8'), /^app_or_harness_changed=false$/m);
    assert.deepEqual(readLogLines(auditCallsLog), ['audit --prefix pm-work/project-bridge --audit-level=high --registry=https://registry.npmjs.org/']);
    assert.deepEqual(readLogLines(auditEnvLog), ['GO=|GE=|GP=|GS=']);

    // 2b. Touching ONLY spec/, guard/, and non-CI-runtime tools/harness/ keeps app_or_harness_changed=false (zero browser E2E),
    // while touching a CI-executed harness script (e.g. tools/harness/setup-trusted-ref.sh) sets app_or_harness_changed=true
    runGit(workRepo, 'checkout', '-q', '-B', 'spec-guard-harness', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'spec/stub.test.mjs'), "import test from 'node:test';\ntest('ok2', () => {});\n");
    fs.writeFileSync(path.join(workRepo, 'guard/scan.sh'), '#!/usr/bin/env bash\n# note\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(workRepo, 'tools/harness/diff-review.mjs'), '// note\nprocess.exit(0);\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'spec guard non-ci harness only');
    const specOnlySha = runGit(workRepo, 'rev-parse', 'HEAD');
    const prSpecOnly = runTier0({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: prEventPath,
      GITHUB_SHA: specOnlySha,
    });
    assert.equal(prSpecOnly.status, 0, prSpecOnly.stderr);
    assert.match(fs.readFileSync(ghOut, 'utf8'), /^engine_changed=false$/m);
    assert.match(fs.readFileSync(ghOut, 'utf8'), /^app_or_harness_changed=false$/m);

    runGit(workRepo, 'checkout', '-q', '-B', 'ci-executed-harness', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'tools/harness/setup-trusted-ref.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'touch ci-executed harness script');
    const ciHarnessSha = runGit(workRepo, 'rev-parse', 'HEAD');
    const prCiHarness = runTier0({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: prEventPath,
      GITHUB_SHA: ciHarnessSha,
    });
    assert.equal(prCiHarness.status, 0, prCiHarness.stderr);
    assert.match(fs.readFileSync(ghOut, 'utf8'), /^app_or_harness_changed=true$/m);

    // 3. Touching ONLY tools/e2e/package.json audits tools/e2e only and sets app_or_harness_changed=true
    runGit(workRepo, 'checkout', '-q', '-B', 'e2e-pkg', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'tools/e2e/package.json'), '{"name":"tools/e2e","version":"1.0.1"}\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump e2e pkg');
    const e2eSha = runGit(workRepo, 'rev-parse', 'HEAD');

    const prE2e = runTier0({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: prEventPath,
      GITHUB_SHA: e2eSha,
    });
    assert.equal(prE2e.status, 0, prE2e.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), ['audit --prefix tools/e2e --audit-level=high --registry=https://registry.npmjs.org/']);

    // 4. Touching app/package-lock.json audits app on BOTH push (main) and merge_group
    runGit(workRepo, 'checkout', '-q', '-B', 'app-lock', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'app/package-lock.json'), '{"lockfileVersion":3,"rev":2}\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump app lock');
    const appSha = runGit(workRepo, 'rev-parse', 'HEAD');

    const pushApp = runTier0({
      GITHUB_EVENT_NAME: 'push',
      GITHUB_EVENT_PATH: pushEventPath,
      GITHUB_SHA: appSha,
    });
    assert.equal(pushApp.status, 0, pushApp.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), ['audit --prefix app --audit-level=high --registry=https://registry.npmjs.org/']);

    const mgEventPath = path.join(rt, 'mg-event.json');
    fs.writeFileSync(
      mgEventPath,
      JSON.stringify({ merge_group: { base_ref: 'refs/heads/main', base_sha: baseSha, head_sha: appSha } }),
    );
    const mgApp = runTier0({
      GITHUB_EVENT_NAME: 'merge_group',
      GITHUB_EVENT_PATH: mgEventPath,
      GITHUB_SHA: appSha,
    });
    assert.equal(mgApp.status, 0, mgApp.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), ['audit --prefix app --audit-level=high --registry=https://registry.npmjs.org/']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-21: run-tier0.sh fails immediately on vulnerabilities/deterministic errors and uses bounded 3x retry (fail-closed) on transient errors', () => {
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-npm-audit-retry-'));
  try {
    const { workRepo, rt, binDir } = createTier0Fixture(tmp);
    const auditCallsLog = path.join(rt, 'audit-calls.log');
    const auditEnvLog = path.join(rt, 'audit-env.log');
    const countFile = path.join(rt, 'attempt-count');
    const ghOut = path.join(rt, 'github_output');
    const prEventPath = path.join(rt, 'pr-event.json');
    fs.writeFileSync(prEventPath, JSON.stringify({ pull_request: { user: { login: 'pycabbage' }, title: 't', body: '' } }));

    runGit(workRepo, 'checkout', '-q', '-B', 'dep-bump', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'app/package-lock.json'), '{"lockfileVersion":3,"rev":3}\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump app lock');
    const headSha = runGit(workRepo, 'rev-parse', 'HEAD');

    const runPr = () => {
      fs.rmSync(auditCallsLog, { force: true });
      fs.rmSync(auditEnvLog, { force: true });
      fs.rmSync(countFile, { force: true });
      fs.writeFileSync(ghOut, '');
      return spawnSync('bash', ['tools/harness/run-tier0.sh'], {
        cwd: workRepo,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          RUNNER_TEMP: rt,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_BASE_REF: 'main',
          GITHUB_EVENT_PATH: prEventPath,
          GITHUB_SHA: headSha,
          GITHUB_OUTPUT: ghOut,
        },
      });
    };

    // 1. Large (>128KB) vulnerability report (even if advisory text mentions 502 Bad Gateway) -> fails closed on attempt 1 (zero retries, zero SIGPIPE)
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `printf '# npm audit report\\n\\nws 8.0.0 - 8.22.2\\nSeverity: high\\n502 Bad Gateway proxy handling DoS\\n3 high severity vulnerabilities\\n'
head -c 131072 /dev/zero | tr '\\0' 'x'
printf '\\n'
exit 1`,
    });
    const vulnRes = runPr();
    assert.equal(vulnRes.status, 1);
    assert.match(vulnRes.stderr, /# npm audit report/);
    assert.equal(readLogLines(auditCallsLog).length, 1);

    // 2. Deterministic local lockfile error (ENOLOCK) -> fails closed on attempt 1 (zero retries)
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `printf 'npm error code ENOLOCK\\nnpm error audit This command requires an existing lockfile.\\n' >&2
exit 1`,
    });
    const noLockRes = runPr();
    assert.equal(noLockRes.status, 1);
    assert.match(noLockRes.stderr, /ENOLOCK/);
    assert.equal(readLogLines(auditCallsLog).length, 1);

    // 3. Transient 503 on attempt 1, succeeds on attempt 2 -> passes after 2 attempts
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `n=0
[ -f ${JSON.stringify(countFile)} ] && n=$(cat ${JSON.stringify(countFile)})
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -eq 1 ]; then
  printf 'npm warn audit 503 Service Unavailable - POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk\\nnpm error audit endpoint returned an error\\n' >&2
  exit 1
fi
printf 'found 0 vulnerabilities\\n'
exit 0`,
    });
    const transientOkRes = runPr();
    assert.equal(transientOkRes.status, 0, transientOkRes.stderr);
    assert.equal(readLogLines(auditCallsLog).length, 2);
    assert.match(transientOkRes.stderr, /transient error on attempt 1\/3; retrying/);

    // 4. Persistent transient network error across all 3 attempts -> fails closed after 3 attempts
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `printf 'npm error code ETIMEDOUT\\nnpm error audit endpoint returned an error\\n' >&2
exit 1`,
    });
    const exhaustedRes = runPr();
    assert.equal(exhaustedRes.status, 1);
    assert.equal(readLogLines(auditCallsLog).length, 3);
    assert.match(exhaustedRes.stderr, /transient error on attempt 1\/3; retrying/);
    assert.match(exhaustedRes.stderr, /transient error on attempt 2\/3; retrying/);
    assert.match(exhaustedRes.stderr, /ETIMEDOUT/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-21: run-dependabot-tier0.sh skips Cargo-only PRs, audits 3-way merged dep-app on package*.json diffs, retries transient errors, and fails closed with cleanup', () => {
  const tmp = fs.mkdtempSync(path.join(repo, '.tmp-npm-audit-dep-'));
  try {
    const { workRepo, rt, binDir } = createTier0Fixture(tmp);
    const auditCallsLog = path.join(rt, 'audit-calls.log');
    const auditEnvLog = path.join(rt, 'audit-env.log');
    const countFile = path.join(rt, 'dep-count');

    // Create Cargo-only PR (#201)
    runGit(workRepo, 'checkout', '-q', '-b', 'dependabot/cargo/lift/foo-1.0.1', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'lift/Cargo.lock'), 'version = 4\n# updated\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump cargo');
    const cargoSha = runGit(workRepo, 'rev-parse', 'HEAD');
    runGit(workRepo, 'push', '-q', 'origin', 'HEAD:refs/pull/201/head');

    // Create app lockfile PR (#202)
    runGit(workRepo, 'checkout', '-q', '-b', 'dependabot/npm_and_yarn/app/wrangler-4.174.0', 'origin/main');
    fs.writeFileSync(path.join(workRepo, 'app/package-lock.json'), '{"lockfileVersion":3,"wrangler":"4.174.0"}\n');
    runGit(workRepo, 'add', '-A');
    runGit(workRepo, 'commit', '--no-gpg-sign', '-q', '-m', 'bump app lock');
    const appPrSha = runGit(workRepo, 'rev-parse', 'HEAD');
    runGit(workRepo, 'push', '-q', 'origin', 'HEAD:refs/pull/202/head');

    runGit(workRepo, 'checkout', '-q', 'main');
    runGit(workRepo, 'branch', '-q', '-D', 'dependabot/cargo/lift/foo-1.0.1', 'dependabot/npm_and_yarn/app/wrangler-4.174.0');

    const runDepTier0 = (resolvePayload) => {
      fs.rmSync(auditCallsLog, { force: true });
      fs.rmSync(auditEnvLog, { force: true });
      fs.rmSync(countFile, { force: true });
      fs.writeFileSync(path.join(rt, 'resolve.json'), JSON.stringify(resolvePayload));
      return spawnSync('bash', ['tools/harness/run-dependabot-tier0.sh'], {
        cwd: workRepo,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          RUNNER_TEMP: rt,
          GITHUB_WORKSPACE: workRepo,
          GITHUB_OUTPUT: path.join(rt, 'gh_out'),
          GITHUB_STEP_SUMMARY: path.join(rt, 'gh_sum'),
        },
      });
    };

    // 1. Cargo-only Dependabot PR -> 0 npm audit calls
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: 'echo "found 0 vulnerabilities"\nexit 0',
    });
    const cargoRes = runDepTier0({
      ok: true,
      allowedFiles: true,
      prNumber: 201,
      headSha: cargoSha,
      baseRef: 'main',
      engineChanged: true,
      appOrHarnessChanged: false,
    });
    assert.equal(cargoRes.status, 0, cargoRes.stderr);
    assert.deepEqual(readLogLines(auditCallsLog), []);

    // 2. App lockfile Dependabot PR (transient 502 then success) -> audits 3-way merged $RUNNER_TEMP/dep-app/app with scrubbed env
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `n=0
[ -f ${JSON.stringify(countFile)} ] && n=$(cat ${JSON.stringify(countFile)})
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -eq 1 ]; then
  printf 'npm warn audit 502 Bad Gateway\\nnpm error audit endpoint returned an error\\n' >&2
  exit 1
fi
printf 'found 0 vulnerabilities\\n'
exit 0`,
    });
    const appOkRes = runDepTier0({
      ok: true,
      allowedFiles: true,
      prNumber: 202,
      headSha: appPrSha,
      baseRef: 'main',
      engineChanged: false,
      appOrHarnessChanged: true,
    });
    assert.equal(appOkRes.status, 0, appOkRes.stderr);
    const expectedPrefix = path.join(rt, 'dep-app', 'app');
    assert.deepEqual(readLogLines(auditCallsLog), [
      `audit --prefix ${expectedPrefix} --audit-level=high --registry=https://registry.npmjs.org/`,
      `audit --prefix ${expectedPrefix} --audit-level=high --registry=https://registry.npmjs.org/`,
    ]);
    assert.deepEqual(readLogLines(auditEnvLog), ['GO=|GE=|GP=|GS=', 'GO=|GE=|GP=|GS=']);
    assert.equal(fs.existsSync(path.join(rt, 'dep-app')), true);

    // 3. App lockfile Dependabot PR with high vulnerability -> fails closed on attempt 1 and cleans up $RUNNER_TEMP/dep-app
    writeFakeNpm(binDir, {
      auditCallsLog,
      auditEnvLog,
      auditScriptBody: `printf '# npm audit report\\n\\nws 8.0.0 - 8.22.2\\nSeverity: high\\n3 high severity vulnerabilities\\n'
exit 1`,
    });
    const appVulnRes = runDepTier0({
      ok: true,
      allowedFiles: true,
      prNumber: 202,
      headSha: appPrSha,
      baseRef: 'main',
      engineChanged: false,
      appOrHarnessChanged: true,
    });
    assert.equal(appVulnRes.status, 1);
    assert.equal(readLogLines(auditCallsLog).length, 1);
    assert.match(appVulnRes.stderr, /# npm audit report/);
    assert.equal(fs.existsSync(path.join(rt, 'dep-app')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C-21: repository package-lock.json files pin patched wrangler/ws versions above GHSA-37g9-w4hg-h9qr', () => {
  for (const pkg of ['app', 'pm-work/project-bridge', 'tools/e2e']) {
    const lockPath = path.join(repo, pkg, 'package-lock.json');
    assert.equal(fs.existsSync(lockPath), true, `missing ${lockPath}`);
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.ok(Number(lock.lockfileVersion) >= 3, `${pkg} lockfileVersion must be >= 3`);
    const packages = lock.packages ?? {};
    for (const [pkgPath, entry] of Object.entries(packages)) {
      if (pkgPath === 'node_modules/ws' || pkgPath.endsWith('/node_modules/ws')) {
        assert.ok(
          compareSemver(entry.version, '8.23.1') >= 0,
          `${pkg}: ${pkgPath} must be >= 8.23.1 (got ${entry.version})`,
        );
      }
      if (pkgPath === 'node_modules/wrangler' || pkgPath.endsWith('/node_modules/wrangler')) {
        assert.ok(
          compareSemver(entry.version, '4.173.1') >= 0,
          `${pkg}: ${pkgPath} must be >= 4.173.1 (got ${entry.version})`,
        );
      }
    }
  }
});
