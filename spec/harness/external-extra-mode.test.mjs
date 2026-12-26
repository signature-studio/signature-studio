// spec/harness/external-extra-mode.test.mjs
// Behavioral tests for tools/harness/external-extra-mode.mjs (L-133b trusted-operator data-only mode).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { EXTERNAL_EXTRA_DATA_FILES, evaluateExternalExtraMode } from '../../tools/harness/external-extra-mode.mjs';
import { isolatedEnv } from './_isolated-home.mjs';

const REPO_NAME = 'signature-studio/signature-studio';

const GIT_ENV = isolatedEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

function runGit(dir, args) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'user.name=Test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    { cwd: dir, encoding: 'utf8', env: GIT_ENV },
  ).trim();
}

test('external-extra-mode: enforces pull_request-only, fast-path diff, trusted operator, SHA/2-parent merge integrity, and regular 100644 non-symlink files', () => {
  assert.deepEqual(EXTERNAL_EXTRA_DATA_FILES, ['ci/external-extra.tsv', 'ci/artifacts.lock']);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-ext-extra-'));
  try {
    const work = path.join(tmp, 'work');
    fs.mkdirSync(path.join(work, 'ci'), { recursive: true });
    runGit(work, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(work, 'ci/external-extra.tsv'), 'foo\tsmall\tinstallers/foo.zip\t10\tFoo\n');
    fs.writeFileSync(path.join(work, 'ci/artifacts.lock'), `installers/foo.zip\t10\t${'a'.repeat(64)}\tetag1\n`);
    fs.writeFileSync(path.join(work, 'README.md'), 'base\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-q', '-m', 'base']);
    const baseSha = runGit(work, ['rev-parse', 'HEAD']);
    runGit(work, ['update-ref', 'refs/remotes/origin/main', baseSha]);

    const writeEvent = (name, obj) => {
      const p = path.join(tmp, `${name}.json`);
      fs.writeFileSync(p, JSON.stringify(obj));
      return p;
    };
    const makePr = (overrides = {}) => ({
      isCrossRepository: false,
      user: { login: 'pycabbage', type: 'User' },
      head: { ref: 'harness/extra-data', sha: baseSha, repo: { full_name: REPO_NAME, fork: false } },
      base: { ref: 'main', repo: { full_name: REPO_NAME } },
      ...overrides,
    });
    const makeEnv = (evPath, sha, extra = {}) => ({
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: REPO_NAME,
      GITHUB_EVENT_PATH: evPath,
      GITHUB_SHA: sha,
      ...extra,
    });

    // 1. Unchanged data files -> fail-closed fast-path
    runGit(work, ['checkout', '-q', '-b', 'harness/unrelated']);
    fs.writeFileSync(path.join(work, 'README.md'), 'changed\n');
    runGit(work, ['commit', '-q', '-am', 'unrelated']);
    const unrelatedSha = runGit(work, ['rev-parse', 'HEAD']);
    const evUnrelated = writeEvent('unrelated', {
      pull_request: makePr({
        head: { ref: 'harness/unrelated', sha: unrelatedSha, repo: { full_name: REPO_NAME, fork: false } },
      }),
    });
    assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(evUnrelated, unrelatedSha), cwd: work }), {
      useHead: false,
      reason: 'data-files-unchanged',
    });

    // 2. Trusted-operator PR modifying ci/external-extra.tsv -> ALLOW
    runGit(work, ['checkout', '-q', '-b', 'harness/extra-data', baseSha]);
    fs.appendFileSync(path.join(work, 'ci/external-extra.tsv'), 'bar\tsmall\tinstallers/bar.zip\t20\tBar\n');
    runGit(work, ['commit', '-q', '-am', 'add bar']);
    const prHeadSha = runGit(work, ['rev-parse', 'HEAD']);
    const validPr = makePr({
      head: { ref: 'harness/extra-data', sha: prHeadSha, repo: { full_name: REPO_NAME, fork: false } },
    });
    const validEv = writeEvent('valid', { pull_request: validPr });
    assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(validEv, prHeadSha), cwd: work }), {
      useHead: true,
      reason: 'trusted-operator-data-only',
    });

    // 3. Non-pull_request events denied
    for (const evName of ['merge_group', 'push', 'issue_comment', '']) {
      assert.deepEqual(
        evaluateExternalExtraMode({ env: makeEnv(validEv, prHeadSha, { GITHUB_EVENT_NAME: evName }), cwd: work }),
        {
          useHead: false,
          reason: 'non-pull-request-event',
        },
      );
    }

    // 4. Untrusted author, bot, agent/dependabot branch, fork, repo mismatch, non-main base, SHA mismatch denied
    const denyCases = [
      [{ user: { login: 'outsider', type: 'User' } }, 'untrusted-author'],
      [{ user: { login: 'pycabbage', type: 'Bot' } }, 'untrusted-author'],
      [{ user: { login: WORKER_BOT_LOGIN, type: 'Bot' } }, 'untrusted-author'],
      [{ head: { ...validPr.head, ref: 'agent/issue-99' } }, 'disallowed-head-ref'],
      [{ head: { ...validPr.head, ref: 'dependabot/cargo/x' } }, 'disallowed-head-ref'],
      [{ head: { ...validPr.head, repo: { full_name: REPO_NAME, fork: true } } }, 'cross-repo-or-fork'],
      [{ isCrossRepository: true }, 'cross-repo-or-fork'],
      [{ head: { ...validPr.head, repo: { full_name: 'evil/repo', fork: false } } }, 'repo-mismatch'],
      [{ base: { ref: 'dev', repo: { full_name: REPO_NAME } } }, 'non-main-base'],
      [{ head: { ...validPr.head, sha: 'b'.repeat(40) } }, 'head-pr-sha-mismatch'],
    ];
    for (let idx = 0; idx < denyCases.length; idx += 1) {
      const [patch, reason] = denyCases[idx];
      const p = writeEvent(`deny-${idx}`, { pull_request: { ...validPr, ...patch } });
      assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(p, prHeadSha), cwd: work }), {
        useHead: false,
        reason,
      });
    }

    // 5. Working-tree dirty data file denied
    fs.appendFileSync(path.join(work, 'ci/external-extra.tsv'), '# dirty\n');
    assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(validEv, prHeadSha), cwd: work }), {
      useHead: false,
      reason: 'working-tree-mismatch',
    });
    runGit(work, ['checkout', '--', 'ci/external-extra.tsv']);

    // 6. 2-parent merge commit (refs/pull/<N>/merge) accepted
    runGit(work, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(work, 'README.md'), 'main-advanced\n');
    runGit(work, ['commit', '-q', '-am', 'advance main']);
    runGit(work, ['merge', '-q', '--no-ff', 'harness/extra-data', '-m', 'merge pr']);
    const mergeSha = runGit(work, ['rev-parse', 'HEAD']);
    assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(validEv, mergeSha), cwd: work }), {
      useHead: true,
      reason: 'trusted-operator-data-only',
    });

    // 7. Symlink replacement for data file rejected
    fs.rmSync(path.join(work, 'ci/external-extra.tsv'));
    fs.symlinkSync(path.join(work, 'README.md'), path.join(work, 'ci/external-extra.tsv'));
    assert.deepEqual(evaluateExternalExtraMode({ env: makeEnv(validEv, mergeSha), cwd: work }), {
      useHead: false,
      reason: 'symlink-rejected',
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
