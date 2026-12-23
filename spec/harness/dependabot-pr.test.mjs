// spec/harness/dependabot-pr.test.mjs
// Behavioral tests for tools/harness/dependabot-pr.mjs (L-110 / L-128 fail-closed Dependabot & PR-review triggers).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDependabotAllowedFiles, isDependabotPr } from '../../tools/harness/auto-merge-gate.mjs';
import { DEPENDABOT_LOGIN } from '../../tools/harness/constants.mjs';
import { validateDependabotPrPayload } from '../../tools/harness/dependabot-pr.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEPENDABOT_PR_CLI = path.join(REPO_ROOT, 'tools', 'harness', 'dependabot-pr.mjs');
const DEPENDABOT_ENGINE_PRE_SH = path.join(REPO_ROOT, 'tools', 'harness', 'run-dependabot-engine-pre.sh');
const RUN_TIER0_SH = path.join(REPO_ROOT, 'tools', 'harness', 'run-tier0.sh');

const REPO = 'signature-studio/signature-studio';
const HEAD_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_SHA = '1'.repeat(40);

function makeDepPr(overrides = {}) {
  return {
    number: 1584,
    state: 'open',
    draft: false,
    changed_files: 2,
    user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
    head: {
      ref: 'dependabot/npm_and_yarn/app/vite-6.0.0',
      sha: HEAD_SHA,
      repo: { full_name: REPO },
    },
    base: { ref: 'main', repo: { full_name: REPO } },
    labels: [],
    ...overrides,
  };
}

test('dependabot-pr: enforces Dependabot identity, path allowlist, and fail-closed payload validation', () => {
  const depPr = makeDepPr();
  assert.equal(isDependabotPr(depPr), true);
  assert.equal(isDependabotPr({ ...depPr, head: { ...depPr.head, repo: { full_name: 'fork/repo' } } }), false);
  assert.equal(isDependabotPr({ ...depPr, head: { ...depPr.head, ref: 'feat/bump' } }), false);
  assert.equal(isDependabotPr({ ...depPr, base: { ...depPr.base, ref: 'dev' } }), false);
  assert.equal(isDependabotPr({ ...depPr, user: { login: 'pycabbage' } }), false);

  assert.equal(
    isDependabotAllowedFiles([
      'app/package.json',
      'app/package-lock.json',
      'lift/Cargo.toml',
      'lift/Cargo.lock',
      'lift/crates/ss-interp/Cargo.toml',
      'lift/crates/ss-interp/Cargo.lock',
    ]),
    true,
  );
  for (const badFiles of [
    [],
    ['lift/../Cargo.toml'],
    ['.github/workflows/pr-review.yml'],
    ['.github/actions/setup-r2/action.yml'],
    ['tools/harness/mint-app-token.sh'],
    ['ci/artifacts.lock'],
    ['app/src/main.ts'],
    [{ filename: 'app/package.json', status: 'removed' }],
    [{ filename: 'app/package.json', previous_filename: 'app/src/main.ts', status: 'renamed' }],
  ]) {
    assert.equal(isDependabotAllowedFiles(badFiles), false, `expected rejected files: ${JSON.stringify(badFiles)}`);
  }

  const okPayload = validateDependabotPrPayload({
    pr: makeDepPr({ changed_files: 2 }),
    files: [
      { filename: 'app/package.json', status: 'modified' },
      { filename: 'app/package-lock.json', status: 'modified' },
    ],
    repo: REPO,
    expectedSha: HEAD_SHA,
    mode: 'run',
    prAfter: { head: { sha: HEAD_SHA } },
  });
  assert.deepEqual(okPayload, {
    ok: true,
    mode: 'run',
    prNumber: 1584,
    headSha: HEAD_SHA,
    baseRef: 'main',
    engineChanged: false,
    appOrHarnessChanged: true,
    allowedFiles: true,
  });

  // Fail closed on head SHA race, changed_files mismatch, and out-of-allowlist files
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr(),
      files: [
        { filename: 'app/package.json', status: 'modified' },
        { filename: 'app/package-lock.json', status: 'modified' },
      ],
      repo: REPO,
      expectedSha: HEAD_SHA,
      prAfter: { head: { sha: OTHER_SHA } },
    }).ok,
    false,
  );
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr({ changed_files: 3 }),
      files: [
        { filename: 'app/package.json', status: 'modified' },
        { filename: 'app/package-lock.json', status: 'modified' },
      ],
      repo: REPO,
      expectedSha: HEAD_SHA,
    }).ok,
    false,
  );
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr({ changed_files: 1 }),
      files: [{ filename: '.github/workflows/pr-review.yml', status: 'modified' }],
      repo: REPO,
      expectedSha: HEAD_SHA,
    }).ok,
    false,
  );

  // CLI rejects retired legacy flags (e.g. --pr-review) fail-closed (exit 2)
  const badFlags = spawnSync(
    process.execPath,
    [DEPENDABOT_PR_CLI, 'resolve', '--pr', '1601', '--head-sha', HEAD_SHA, '--pr-review'],
    { encoding: 'utf8', env: { ...process.env, GH_REPO: REPO } },
  );
  assert.equal(badFlags.status, 2);
  assert.match(badFlags.stderr, /unsupported argument/);
});

test('run-dependabot-engine-pre.sh unshallows shallow clone, computes true 3-way merge-tree, and verifies staged outputs', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'ss-v3-dep-eng-pre-'));
  try {
    const bareRepo = path.join(work, 'origin.git');
    const seedRepo = path.join(work, 'seed');
    const shallowClone = path.join(work, 'shallow');
    const fakeBin = path.join(work, 'bin');
    const runnerTemp = path.join(work, 'rt');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(runnerTemp, { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const git = (cwd, args) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
        cwd,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();

    git(work, ['init', '--bare', bareRepo]);
    git(work, ['clone', bareRepo, seedRepo]);
    git(seedRepo, ['checkout', '-b', 'main']);
    writeFileSync(path.join(seedRepo, 'base.txt'), 'v1\n');
    git(seedRepo, ['add', 'base.txt']);
    git(seedRepo, ['commit', '-m', 'base commit']);
    // Create PR branch off base commit
    git(seedRepo, ['checkout', '-b', 'dep-branch']);
    writeFileSync(path.join(seedRepo, 'pr.txt'), 'from-pr\n');
    git(seedRepo, ['add', 'pr.txt']);
    git(seedRepo, ['commit', '-m', 'pr commit']);
    const prSha = git(seedRepo, ['rev-parse', 'HEAD']);
    git(seedRepo, ['push', 'origin', 'HEAD:refs/pull/77/head']);
    // Advance main by 2 commits so a depth=1 shallow clone lacks the merge base
    git(seedRepo, ['checkout', 'main']);
    writeFileSync(path.join(seedRepo, 'main1.txt'), 'm1\n');
    git(seedRepo, ['add', 'main1.txt']);
    git(seedRepo, ['commit', '-m', 'main advance 1']);
    writeFileSync(path.join(seedRepo, 'main2.txt'), 'm2\n');
    git(seedRepo, ['add', 'main2.txt']);
    git(seedRepo, ['commit', '-m', 'main advance 2']);
    git(seedRepo, ['push', 'origin', 'main']);

    // Shallow clone (--depth=1 via file:// URL so git creates a genuine shallow boundary)
    git(work, ['clone', '--depth=1', '--branch', 'main', `file://${bareRepo}`, shallowClone]);
    assert.equal(git(shallowClone, ['rev-parse', '--is-shallow-repository']), 'true');

    // Fake rustup, npm, cargo that materialize expected release artifacts
    for (const tool of ['rustup', 'npm']) {
      const p = path.join(fakeBin, tool);
      writeFileSync(p, '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(p, 0o755);
    }
    const fakeCargo = path.join(fakeBin, 'cargo');
    writeFileSync(
      fakeCargo,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'mkdir -p lift/target/release lift/target/wasm32-unknown-unknown/release lift/crates/ss-interp/target/wasm32-unknown-unknown/release',
        'for f in lift/target/release/ss-build lift/target/release/ss-wasmgen lift/target/release/ss-pe lift/target/release/ss-decode lift/target/wasm32-unknown-unknown/release/libss_rt_rust.a lift/crates/ss-interp/target/wasm32-unknown-unknown/release/libss_interp.a; do',
        '  echo "stub-artifact" > "$f"',
        'done',
        '',
      ].join('\n'),
    );
    chmodSync(fakeCargo, 0o755);

    const res = spawnSync('bash', [DEPENDABOT_ENGINE_PRE_SH, '77', prSha, 'main'], {
      cwd: shallowClone,
      encoding: 'utf8',
      env: {
        ...gitEnv,
        PATH: `${fakeBin}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
      },
    });
    assert.equal(res.status, 0, `run-dependabot-engine-pre.sh failed: ${res.stderr}`);
    assert.equal(git(shallowClone, ['rev-parse', '--is-shallow-repository']), 'false', 'must unshallow repository');
    assert.equal(readFileSync(path.join(shallowClone, 'pr.txt'), 'utf8'), 'from-pr\n');
    assert.equal(readFileSync(path.join(shallowClone, 'main2.txt'), 'utf8'), 'm2\n');
    assert.equal(readFileSync(path.join(runnerTemp, 'dep-rust', 'bin', 'ss-build'), 'utf8'), 'stub-artifact\n');
    assert.equal(
      existsSync(path.join(runnerTemp, 'dep-rust', 'st')),
      false,
      'retired Option-A st libs must not be staged',
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('run-tier0.sh issue_comment Dependabot Step 2 validates resolve.json, builds dep-app, copies safe app/dist, and rejects symlinks', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'ss-v3-tier0-dep-'));
  try {
    const runnerTemp = path.join(work, 'rt');
    const depApp = path.join(runnerTemp, 'dep-app', 'app');
    const fakeBin = path.join(work, 'bin');
    const ghOut = path.join(work, 'gh.out');
    mkdirSync(depApp, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(ghOut, '');

    const fakeNpm = path.join(fakeBin, 'npm');
    writeFileSync(
      fakeNpm,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [[ "$*" == *"run build"* ]]; then',
        `  mkdir -p "${depApp}/dist"`,
        `  echo "bundle-ok" > "${depApp}/dist/index.html"`,
        'fi',
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(fakeNpm, 0o755);

    // 1. Fail closed when resolve.json has ok=false
    writeFileSync(
      path.join(runnerTemp, 'resolve.json'),
      JSON.stringify({ ok: false, allowedFiles: false, reason: 'disallowed file' }),
    );
    const failRes = spawnSync('bash', [RUN_TIER0_SH], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: 'issue_comment',
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOut,
      },
    });
    assert.equal(failRes.status, 1);
    assert.match(failRes.stderr, /validation failed/);
    assert.equal(existsSync(path.join(runnerTemp, 'dep-app')), false, 'EXIT trap must clean up dep-app on failure');

    // 2. Valid resolve.json builds dep-app/app, copies regular app/dist files, removes dep-app, and writes outputs
    mkdirSync(depApp, { recursive: true });
    writeFileSync(ghOut, '');
    writeFileSync(
      path.join(runnerTemp, 'resolve.json'),
      JSON.stringify({
        ok: true,
        allowedFiles: true,
        engineChanged: false,
        appOrHarnessChanged: true,
        headSha: HEAD_SHA,
      }),
    );
    const okRes = spawnSync('bash', [RUN_TIER0_SH], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: 'issue_comment',
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOut,
      },
    });
    assert.equal(okRes.status, 0, `run-tier0.sh issue_comment failed: ${okRes.stderr}`);
    assert.equal(readFileSync(path.join(work, 'app', 'dist', 'index.html'), 'utf8'), 'bundle-ok\n');
    const outText = readFileSync(ghOut, 'utf8');
    assert.match(outText, /engine_changed=false/);
    assert.match(outText, /app_or_harness_changed=true/);
    assert.match(outText, new RegExp(`sha=${HEAD_SHA}`));
    assert.equal(existsSync(path.join(runnerTemp, 'dep-app')), false, 'dep-app must be cleaned up after copy');

    // 3. Reject symlinked entry inside dep-app/app/dist fail-closed
    mkdirSync(path.join(depApp, 'dist'), { recursive: true });
    symlinkSync('/etc/hosts', path.join(depApp, 'dist', 'evil-link'));
    const symRes = spawnSync('bash', [RUN_TIER0_SH], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GITHUB_EVENT_NAME: 'issue_comment',
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: ghOut,
      },
    });
    assert.equal(symRes.status, 1);
    assert.match(symRes.stderr, /symlink or non-regular entry rejected/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('run-dependabot-tier0.sh unshallows, runs guard/flags.sh against merge-base, and still fails closed on real deletions/flags/orphan heads', () => {
  const work = mkdtempSync(path.join(tmpdir(), 'ss-v3-dep-flags-base-'));
  try {
    const bareRepo = path.join(work, 'origin.git');
    const seedRepo = path.join(work, 'seed');
    const shallowClone = path.join(work, 'shallow');
    const fakeBin = path.join(work, 'bin');
    const runnerTemp = path.join(work, 'rt');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(runnerTemp, { recursive: true });

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_PARAMETERS: "'commit.gpgsign=false' 'tag.gpgSign=false'",
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const git = (cwd, args) =>
      execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
        cwd,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();
    const writeFile = (root, rel, body, mode) => {
      const full = path.join(root, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, body, mode ? { mode } : undefined);
    };

    git(work, ['init', '--bare', bareRepo]);
    git(bareRepo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(work, ['clone', bareRepo, seedRepo]);
    git(seedRepo, ['checkout', '-b', 'main']);

    // Seed base main commit with real run-dependabot-tier0.sh, guard/{flags,scan}.sh, and diff-review.mjs
    for (const rel of [
      'tools/harness/run-dependabot-tier0.sh',
      'tools/harness/diff-review.mjs',
      'tools/harness/constants.mjs',
      'guard/flags.sh',
      'guard/scan.sh',
    ]) {
      const dst = path.join(seedRepo, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, rel), dst);
    }
    writeFile(seedRepo, 'guard/deploy-lint.sh', '#!/usr/bin/env bash\nexit 0\n', 0o755);
    for (const spec of ['spec/ci/guard.test.mjs', 'spec/ci/workflows.test.mjs', 'spec/ci/ledger.test.mjs']) {
      writeFile(seedRepo, spec, "import test from 'node:test';\ntest('ok', () => {});\n");
    }
    writeFile(seedRepo, 'app/package.json', '{"name":"app","version":"1.0.0"}\n');
    writeFile(seedRepo, 'app/package-lock.json', '{"lockfileVersion":3,"rev":1}\n');
    writeFile(seedRepo, 'app/src/cfg.ts', 'export const oldFlag = process.env.SS_OLD_OPT;\n');
    writeFile(seedRepo, 'pm-work/project-bridge/src/existing.ts', 'export const existing = 1;\n');
    git(seedRepo, ['add', '-A']);
    git(seedRepo, ['commit', '-m', 'base commit']);
    const baseSha = git(seedRepo, ['rev-parse', 'HEAD']);

    // PR #101: clean Dependabot PR rooted at older base commit
    git(seedRepo, ['checkout', '-b', 'dependabot/npm_and_yarn/app/vite-1.0.1', baseSha]);
    writeFile(seedRepo, 'app/package-lock.json', '{"lockfileVersion":3,"rev":2}\n');
    git(seedRepo, ['add', 'app/package-lock.json']);
    git(seedRepo, ['commit', '-m', 'bump app lockfile']);
    const cleanPrSha = git(seedRepo, ['rev-parse', 'HEAD']);
    git(seedRepo, ['push', 'origin', 'HEAD:refs/pull/101/head']);

    // PR #102: genuinely deletes an existing protected file relative to merge-base
    git(seedRepo, ['checkout', '-b', 'dependabot/delete-protected', baseSha]);
    git(seedRepo, ['rm', 'pm-work/project-bridge/src/existing.ts']);
    git(seedRepo, ['commit', '-m', 'delete protected file']);
    const delPrSha = git(seedRepo, ['rev-parse', 'HEAD']);
    git(seedRepo, ['push', 'origin', 'HEAD:refs/pull/102/head']);

    // PR #103: genuinely modifies app/src to add a net-new flag relative to merge-base
    git(seedRepo, ['checkout', '-b', 'dependabot/add-flag', baseSha]);
    writeFile(
      seedRepo,
      'app/src/cfg.ts',
      'export const oldFlag = process.env.SS_OLD_OPT;\nexport const bad = process.env.SS_NEW_OPT;\n',
    );
    git(seedRepo, ['add', 'app/src/cfg.ts']);
    git(seedRepo, ['commit', '-m', 'add net-new flag']);
    const flagPrSha = git(seedRepo, ['rev-parse', 'HEAD']);
    git(seedRepo, ['push', 'origin', 'HEAD:refs/pull/103/head']);

    // PR #104: orphan commit with no common ancestor with origin/main
    git(seedRepo, ['checkout', '--orphan', 'dependabot/orphan']);
    git(seedRepo, ['rm', '-rf', '.']);
    writeFile(seedRepo, 'app/package-lock.json', '{"lockfileVersion":3,"rev":99}\n');
    git(seedRepo, ['add', 'app/package-lock.json']);
    git(seedRepo, ['commit', '-m', 'orphan commit']);
    const orphanPrSha = git(seedRepo, ['rev-parse', 'HEAD']);
    git(seedRepo, ['push', 'origin', 'HEAD:refs/pull/104/head']);

    // Advance main by 2 commits after PRs branched: add new protected files and remove old flag
    git(seedRepo, ['checkout', 'main']);
    writeFile(seedRepo, 'pm-work/project-bridge/cloudflare.config.ts', 'export default {};\n');
    writeFile(seedRepo, 'pm-work/project-bridge/src/new-module.ts', 'export const added = 1;\n');
    writeFile(seedRepo, 'spec/bridge/new.test.mjs', "import test from 'node:test';\ntest('bridge', () => {});\n");
    git(seedRepo, ['add', '-A']);
    git(seedRepo, ['commit', '-m', 'add new protected bridge files on main']);
    writeFile(seedRepo, 'app/src/cfg.ts', 'export const oldFlag = true;\n');
    git(seedRepo, ['add', 'app/src/cfg.ts']);
    git(seedRepo, ['commit', '-m', 'remove old flag on main']);
    git(seedRepo, ['push', 'origin', 'main']);

    // Shallow clone (--depth=1 via file:// URL so git creates a genuine shallow boundary)
    git(work, ['clone', '--depth=1', '--branch', 'main', `file://${bareRepo}`, shallowClone]);
    assert.equal(git(shallowClone, ['rev-parse', '--is-shallow-repository']), 'true');

    const fakeNpm = path.join(fakeBin, 'npm');
    writeFileSync(fakeNpm, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(fakeNpm, 0o755);

    const runDepTier0 = (prNumber, headSha, appOrHarnessChanged = true) => {
      writeFileSync(
        path.join(runnerTemp, 'resolve.json'),
        JSON.stringify({
          ok: true,
          allowedFiles: true,
          prNumber,
          headSha,
          baseRef: 'main',
          engineChanged: false,
          appOrHarnessChanged,
        }),
      );
      return spawnSync('bash', ['tools/harness/run-dependabot-tier0.sh'], {
        cwd: shallowClone,
        encoding: 'utf8',
        env: {
          ...gitEnv,
          PATH: `${fakeBin}:${process.env.PATH}`,
          RUNNER_TEMP: runnerTemp,
          GITHUB_WORKSPACE: shallowClone,
          GITHUB_OUTPUT: path.join(work, 'gh.out'),
          GITHUB_STEP_SUMMARY: path.join(work, 'summary.md'),
        },
      });
    };

    // 1. Clean Dependabot PR behind main passes guard/flags.sh without false-positive deleted_protected or newflag
    const okRes = runDepTier0(101, cleanPrSha, true);
    assert.equal(
      okRes.status,
      0,
      `expected clean behind-main PR to pass:\nSTDOUT:\n${okRes.stdout}\nSTDERR:\n${okRes.stderr}`,
    );
    assert.equal(git(shallowClone, ['rev-parse', '--is-shallow-repository']), 'false', 'must unshallow repository');
    assert.equal(
      readFileSync(path.join(runnerTemp, 'dep-app', 'app', 'package-lock.json'), 'utf8'),
      '{"lockfileVersion":3,"rev":2}\n',
    );
    assert.equal(
      existsSync(path.join(runnerTemp, 'dep-app', 'pm-work', 'project-bridge', 'cloudflare.config.ts')),
      true,
    );

    // 2. Genuine protected file deletion relative to merge-base still fails closed
    const delRes = runDepTier0(102, delPrSha, false);
    assert.equal(delRes.status, 1, 'expected genuine protected deletion to fail closed');
    assert.match(delRes.stdout, /^deleted_protected\tpm-work\/project-bridge\/src\/existing\.ts$/m);
    assert.doesNotMatch(delRes.stdout, /cloudflare\.config\.ts|spec\/bridge\/new\.test\.mjs/);

    // 3. Genuine net-new flag in modified protected source relative to merge-base still fails closed
    const flagRes = runDepTier0(103, flagPrSha, true);
    assert.equal(flagRes.status, 1, 'expected genuine new flag relative to merge-base to fail closed');
    assert.match(flagRes.stdout, /^newflag\tapp\/src\/cfg\.ts:/m);

    // 4. Orphan PR head with no common ancestor fails closed with clear merge-base error
    const orphanRes = runDepTier0(104, orphanPrSha, false);
    assert.equal(orphanRes.status, 1, 'expected orphan PR head without merge-base to fail closed');
    assert.match(orphanRes.stderr, /failed to compute merge-base/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
