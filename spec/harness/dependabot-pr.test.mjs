// spec/harness/dependabot-pr.test.mjs
// Behavioral tests for tools/harness/dependabot-pr.mjs (L-110 / L-128 fail-closed Dependabot & PR-review triggers).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import { BRIDGE_BOT_LOGIN, DEPENDABOT_LOGIN, WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import {
  DEPENDABOT_RUN_RE,
  extractDependabotEventTrigger,
  extractPrReviewEventTrigger,
  parseDependabotTriggerComment,
  parsePrReviewTriggerComment,
  validateDependabotPrPayload,
  validatePrReviewCommentPayload,
} from '../../tools/harness/dependabot-pr.mjs';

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

function makeWorkerPr(overrides = {}) {
  return {
    number: 1601,
    state: 'open',
    draft: false,
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    head: { ref: 'agent/issue-420', sha: HEAD_SHA, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    ...overrides,
  };
}

test('dependabot-pr: enforces Dependabot identity, path allowlist, and signed bridge marker parsing', () => {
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

  assert.match(`<!-- project-bridge:dependabot:run ${HEAD_SHA} -->`, DEPENDABOT_RUN_RE);
  assert.deepEqual(
    parseDependabotTriggerComment({
      user: { login: BRIDGE_BOT_LOGIN },
      body: `  <!-- project-bridge:dependabot:run ${HEAD_SHA.toUpperCase()} -->\n`,
    }),
    { ok: true, mode: 'run', headSha: HEAD_SHA },
  );
  assert.deepEqual(
    parseDependabotTriggerComment({
      user: { login: BRIDGE_BOT_LOGIN },
      body: `<!-- project-bridge:dependabot:recheck ${HEAD_SHA} source=dequeued -->`,
    }),
    { ok: true, mode: 'recheck', headSha: HEAD_SHA },
  );
  assert.equal(
    parseDependabotTriggerComment({
      user: { login: 'pycabbage' },
      body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->`,
    }).ok,
    false,
  );
});

test('dependabot-pr: extractDependabotEventTrigger and validateDependabotPrPayload fail closed', () => {
  const okEv = extractDependabotEventTrigger('issue_comment', {
    action: 'created',
    issue: { number: 1584, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/1584' } },
    comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:recheck ${HEAD_SHA} -->` },
  });
  assert.deepEqual(okEv, { ok: true, mode: 'recheck', prNumber: 1584, expectedSha: HEAD_SHA });

  assert.equal(
    extractDependabotEventTrigger('pull_request', { action: 'opened', pull_request: makeDepPr() }).ok,
    false,
  );
  assert.equal(
    extractDependabotEventTrigger('issue_comment', {
      action: 'edited',
      issue: { number: 1584, pull_request: {} },
      comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->` },
    }).ok,
    false,
  );
  assert.equal(
    extractDependabotEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 1584 },
      comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->` },
    }).ok,
    false,
  );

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
});

test('dependabot-pr: parses and validates linked-issue auto-merge:recheck and pr-review:rerun triggers', () => {
  const recheckComment = {
    user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
    body: `<!-- project-bridge:auto-merge:recheck pr=#1601 sha=${HEAD_SHA} source=dequeued -->`,
  };
  assert.deepEqual(parsePrReviewTriggerComment(recheckComment), {
    ok: true,
    kind: 'auto-merge-recheck',
    mode: 'recheck',
    prNumber: 1601,
    headSha: HEAD_SHA,
  });
  assert.equal(
    parsePrReviewTriggerComment({ ...recheckComment, user: { login: BRIDGE_BOT_LOGIN, type: 'User' } }).ok,
    false,
  );

  const recheckEv = extractPrReviewEventTrigger('issue_comment', {
    action: 'created',
    issue: { number: 420 },
    comment: recheckComment,
  });
  assert.deepEqual(recheckEv, {
    ok: true,
    kind: 'auto-merge-recheck',
    mode: 'recheck',
    issueNumber: 420,
    prNumber: 1601,
    expectedSha: HEAD_SHA,
  });

  // Reject when PR number equals linked issue number or when comment is on PR instead of linked issue
  assert.equal(
    extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 1601 },
      comment: recheckComment,
    }).ok,
    false,
  );
  assert.equal(
    extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 420, pull_request: {} },
      comment: recheckComment,
    }).ok,
    false,
  );

  const validRecheck = validatePrReviewCommentPayload({
    pr: makeWorkerPr(),
    repo: REPO,
    expectedSha: HEAD_SHA,
    expectedIssueNumber: 420,
    expectedPrNumber: 1601,
    mode: 'recheck',
    kind: 'auto-merge-recheck',
  });
  assert.equal(validRecheck.ok, true);
  assert.equal(validRecheck.prNumber, 1601);

  // Stacked base ref allowed for pr-review-rerun but rejected for auto-merge-recheck
  const stackedPr = makeWorkerPr({ base: { ref: 'agent/issue-419', repo: { full_name: REPO } } });
  assert.equal(
    validatePrReviewCommentPayload({
      pr: stackedPr,
      repo: REPO,
      expectedSha: HEAD_SHA,
      expectedIssueNumber: 420,
      expectedPrNumber: 1601,
      mode: 'run',
      kind: 'pr-review-rerun',
    }).ok,
    true,
  );
  assert.equal(
    validatePrReviewCommentPayload({
      pr: stackedPr,
      repo: REPO,
      expectedSha: HEAD_SHA,
      expectedIssueNumber: 420,
      expectedPrNumber: 1601,
      mode: 'recheck',
      kind: 'auto-merge-recheck',
    }).ok,
    false,
  );

  // CLI rejects incompatible --pr/--head-sha + --pr-review combination fail-closed (exit 2)
  const badFlags = spawnSync(
    process.execPath,
    [DEPENDABOT_PR_CLI, 'resolve', '--pr', '1601', '--head-sha', HEAD_SHA, '--pr-review'],
    { encoding: 'utf8', env: { ...process.env, GH_REPO: REPO } },
  );
  assert.equal(badFlags.status, 2);
  assert.match(badFlags.stderr, /--pr-review/);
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
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();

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
        'mkdir -p lift/target/release lift/target/wasm32-unknown-unknown/release lift/crates/ss-interp/target/wasm32-unknown-unknown/release .tmp-plugin-rt-cache/cargo-st/wasm32-unknown-unknown/release .tmp-plugin-rt-cache/cargo-st/interp/wasm32-unknown-unknown/release',
        'for f in lift/target/release/ss-build lift/target/release/ss-wasmgen lift/target/release/ss-pe lift/target/release/ss-decode lift/target/wasm32-unknown-unknown/release/libss_rt_rust.a lift/crates/ss-interp/target/wasm32-unknown-unknown/release/libss_interp.a .tmp-plugin-rt-cache/cargo-st/wasm32-unknown-unknown/release/libss_rt_rust.a .tmp-plugin-rt-cache/cargo-st/interp/wasm32-unknown-unknown/release/libss_interp.a; do',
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
