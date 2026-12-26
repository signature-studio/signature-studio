// spec/harness/prepare-llm-review-resilience.test.mjs
// End-to-end and unit resilience tests for tools/harness/prepare-llm-review.sh and
// tools/harness/resolve-review-pr.mjs:
// - Buffered `gh api` JSON validation + 5x bounded retry on HTTP 5xx / network / non-JSON
// - Automatic GraphQL `pullRequest` fallback with Bot `[bot]` login normalization & Dependabot scrub
// - Fail-closed natural propagation when both REST and GraphQL fail
// - Strict L-138 compliance (zero explicit non-zero exit / return / process.exit)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REVIEW_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { buildReviewPrompt, extractPriorBlockingReviews } from '../../tools/harness/llm-review.mjs';
import {
  DEFAULT_RETRY_DELAYS_MS,
  fetchReviewPr,
  normalizeGraphqlPr,
  validateReviewPr,
} from '../../tools/harness/resolve-review-pr.mjs';
import { isolatedEnv } from './_isolated-home.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const PREPARE_SH = join(REPO, 'tools', 'harness', 'prepare-llm-review.sh');
const RESOLVE_MJS = join(REPO, 'tools', 'harness', 'resolve-review-pr.mjs');

const GIT_ENV = isolatedEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

function createGitFixture(workDir, prNumber) {
  const originDir = join(workDir, 'origin.git');
  const seedDir = join(workDir, 'seed');
  const checkoutDir = join(workDir, 'checkout');
  const gitEnv = {
    ...GIT_ENV,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd, args) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
    }).trim();

  mkdirSync(originDir, { recursive: true });
  git(originDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['clone', originDir, seedDir]);
  writeFileSync(join(seedDir, 'README.md'), 'base\n');
  git(seedDir, ['add', 'README.md']);
  git(seedDir, ['commit', '-m', 'base commit']);
  git(seedDir, ['push', 'origin', 'main']);

  git(seedDir, ['checkout', '-b', `pr-${prNumber}`]);
  writeFileSync(join(seedDir, 'README.md'), 'base\nchange\n');
  git(seedDir, ['add', 'README.md']);
  git(seedDir, ['commit', '-m', 'pr change']);
  const headSha = git(seedDir, ['rev-parse', 'HEAD']);
  git(seedDir, ['push', 'origin', `HEAD:refs/pull/${prNumber}/head`]);

  git(workDir, ['clone', '--branch', 'main', originDir, checkoutDir]);
  return { checkoutDir, headSha };
}

function writeFakeGh(binDir, logFile, scriptBody) {
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, 'gh');
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
${scriptBody}
`,
    'utf8',
  );
  chmodSync(ghPath, 0o755);
  return ghPath;
}

test('prepare-llm-review.sh retries transient HTTP 503 and non-JSON REST responses before succeeding', () => {
  const work = mkdtempSync(join(tmpdir(), 'v3-prepare-retry-'));
  try {
    const prNumber = 2744;
    const { checkoutDir, headSha } = createGitFixture(work, prNumber);
    const runnerTemp = join(work, 'rt');
    const fakeBin = join(work, 'bin');
    const ghLog = join(work, 'gh.log');
    const counterFile = join(work, 'pr-rest-count');
    mkdirSync(runnerTemp, { recursive: true });
    writeFileSync(counterFile, '0');

    writeFakeGh(
      fakeBin,
      ghLog,
      `
if [ "$1" = "api" ] && [ "$2" = "repos/signature-studio/signature-studio/pulls/${prNumber}" ]; then
  n=$(cat ${JSON.stringify(counterFile)})
  n=$((n + 1))
  printf '%s' "$n" > ${JSON.stringify(counterFile)}
  if [ "$n" -eq 1 ]; then
    echo "Service Unavailable"
    echo "gh: HTTP 503" >&2
    exit 1
  fi
  if [ "$n" -eq 2 ]; then
    echo "Service Unavailable"
    exit 0
  fi
  cat <<'EOF'
{"number":${prNumber},"title":"Fix review","body":"Closes #2741","state":"open","draft":false,"user":{"login":"oc-worker-for-signature-studio[bot]","type":"Bot"},"head":{"ref":"agent/issue-2741","sha":"${headSha}"},"base":{"ref":"main"}}
EOF
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/signature-studio/signature-studio/issues/2741" ]; then
  echo '{"number":2741,"title":"Issue 2741","body":"Spec body","state":"open"}'
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "--paginate" ]; then
  echo '[]'
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`,
    );

    const res = spawnSync('bash', [PREPARE_SH], {
      cwd: checkoutDir,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: String(prNumber),
        HEAD_SHA: headSha,
        BASE_REF: 'main',
        RUNNER_TEMP: runnerTemp,
        PREPARE_REVIEW_RETRY_DELAYS: '0 0 0 0',
      },
    });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr:\n${res.stderr}`);
    assert.equal(readFileSync(counterFile, 'utf8'), '3');

    const calls = readFileSync(ghLog, 'utf8').trim().split('\n');
    assert.equal(
      calls.some((line) => line.startsWith('api graphql')),
      false,
      'must not call GraphQL when REST succeeds on retry',
    );
    const pr = JSON.parse(readFileSync(join(runnerTemp, 'pr.json'), 'utf8'));
    assert.equal(pr.number, prNumber);
    assert.equal(pr.head.ref, 'agent/issue-2741');
    assert.equal(readFileSync(join(runnerTemp, 'review-out', 'linked.txt'), 'utf8'), '2741');
    assert.equal(JSON.parse(readFileSync(join(runnerTemp, 'issue.json'), 'utf8')).number, 2741);
    assert.deepEqual(JSON.parse(readFileSync(join(runnerTemp, 'prior-reviews.json'), 'utf8')), []);
    assert.equal(existsSync(join(runnerTemp, 'chunks', 'manifest.json')), true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('prepare-llm-review.sh falls back to GraphQL after 5x REST 503 and preserves Bot logins, linked issue, and prior reviews', () => {
  const work = mkdtempSync(join(tmpdir(), 'v3-prepare-gql-'));
  try {
    const prNumber = 2744;
    const { checkoutDir, headSha } = createGitFixture(work, prNumber);
    const runnerTemp = join(work, 'rt');
    const fakeBin = join(work, 'bin');
    const ghLog = join(work, 'gh.log');
    const priorSha = '1111111111111111111111111111111111111111';
    mkdirSync(runnerTemp, { recursive: true });

    writeFakeGh(
      fakeBin,
      ghLog,
      `
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *"reviews(last: 100)"*)
      cat <<'EOF'
{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[{"author":{"login":"oc-pm-for-signature-studio","__typename":"Bot"},"commit":{"oid":"${priorSha}"},"state":"CHANGES_REQUESTED","submittedAt":"2026-12-20T10:00:00Z","body":"<!-- harness-v3:llm-review:111111111111 -->\\nFix null guard"}]}}}}}
EOF
      exit 0
      ;;
    *"pullRequest(number:"*)
      cat <<'EOF'
{"data":{"repository":{"pullRequest":{"number":${prNumber},"title":"GraphQL PR Title","body":"Closes #2741","state":"OPEN","isDraft":false,"headRefName":"agent/issue-2741","headRefOid":"${headSha}","headRepository":{"nameWithOwner":"signature-studio/signature-studio"},"baseRefName":"main","baseRepository":{"nameWithOwner":"signature-studio/signature-studio"},"author":{"login":"oc-worker-for-signature-studio","__typename":"Bot"}}}}}
EOF
      exit 0
      ;;
    *"issue(number:"*)
      cat <<'EOF'
{"data":{"repository":{"issue":{"number":2741,"title":"GraphQL Issue","body":"Issue details","state":"OPEN"}}}}
EOF
      exit 0
      ;;
  esac
fi
echo "Service Unavailable"
echo "gh: HTTP 503" >&2
exit 1
`,
    );

    const res = spawnSync('bash', [PREPARE_SH], {
      cwd: checkoutDir,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: String(prNumber),
        HEAD_SHA: headSha,
        BASE_REF: 'main',
        RUNNER_TEMP: runnerTemp,
        PREPARE_REVIEW_RETRY_DELAYS: '0 0 0 0',
      },
    });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstderr:\n${res.stderr}`);
    assert.match(res.stderr, /REST pulls\/2744 failed after retries.*falling back to GraphQL/);

    const calls = readFileSync(ghLog, 'utf8').trim().split('\n');
    const restPrCalls = calls.filter((c) => c === `api repos/signature-studio/signature-studio/pulls/${prNumber}`);
    assert.equal(restPrCalls.length, 5, 'must attempt REST PR endpoint 5 times before GraphQL fallback');

    const pr = JSON.parse(readFileSync(join(runnerTemp, 'pr.json'), 'utf8'));
    assert.equal(pr.number, prNumber);
    assert.equal(pr.title, 'GraphQL PR Title');
    assert.equal(pr.body, 'Closes #2741');
    assert.equal(pr.state, 'open');
    assert.equal(pr.draft, false);
    assert.equal(pr.user.login, 'oc-worker-for-signature-studio[bot]');
    assert.equal(pr.head.ref, 'agent/issue-2741');
    assert.equal(pr.head.sha, headSha);
    assert.equal(pr.head.repo.full_name, 'signature-studio/signature-studio');
    assert.equal(pr.base.ref, 'main');

    assert.equal(readFileSync(join(runnerTemp, 'review-out', 'linked.txt'), 'utf8'), '2741');
    const issue = JSON.parse(readFileSync(join(runnerTemp, 'issue.json'), 'utf8'));
    assert.equal(issue.number, 2741);
    assert.equal(issue.title, 'GraphQL Issue');
    assert.equal(issue.state, 'open');

    const priorReviews = JSON.parse(readFileSync(join(runnerTemp, 'prior-reviews.json'), 'utf8'));
    assert.equal(priorReviews.length, 1);
    assert.equal(priorReviews[0].user.login, REVIEW_BOT_LOGIN);
    assert.equal(priorReviews[0].user.type, 'Bot');
    const extracted = extractPriorBlockingReviews(priorReviews, { currentHeadSha: headSha });
    assert.equal(extracted.length, 1);
    assert.match(extracted[0].body, /Fix null guard/);

    const prompt = buildReviewPrompt({
      agentsMd: '# AGENTS',
      pr,
      issue,
      diffStat: readFileSync(join(runnerTemp, 'diff-stat.txt'), 'utf8'),
      commits: readFileSync(join(runnerTemp, 'commits.txt'), 'utf8'),
      diffPatch: readFileSync(join(runnerTemp, 'diff.patch'), 'utf8'),
      priorReviews,
    });
    assert.match(prompt, /## Pull Request #2744: GraphQL PR Title/);
    assert.match(prompt, /## Linked Issue #2741: GraphQL Issue/);
    assert.match(prompt, /Fix null guard/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('prepare-llm-review.sh GraphQL fallback scrubs Dependabot PR body and fails closed if GraphQL also fails', () => {
  const work = mkdtempSync(join(tmpdir(), 'v3-prepare-dep-fail-'));
  try {
    const prNumber = 2800;
    const { checkoutDir, headSha } = createGitFixture(work, prNumber);
    const fakeBin = join(work, 'bin');
    const ghLog = join(work, 'gh.log');

    // Case A: Dependabot PR via GraphQL fallback scrubs body to ""
    const rtDep = join(work, 'rt-dep');
    mkdirSync(rtDep, { recursive: true });
    writeFakeGh(
      fakeBin,
      ghLog,
      `
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *"reviews(last: 100)"*)
      echo '{"data":{"repository":{"pullRequest":{"reviews":{"nodes":[]}}}}}'
      exit 0
      ;;
    *"pullRequest(number:"*)
      cat <<'EOF'
{"data":{"repository":{"pullRequest":{"number":${prNumber},"title":"Bump foo","body":"Untrusted dependabot body","state":"OPEN","isDraft":false,"headRefName":"dependabot/npm/foo","headRefOid":"${headSha}","headRepository":{"nameWithOwner":"signature-studio/signature-studio"},"baseRefName":"main","baseRepository":{"nameWithOwner":"signature-studio/signature-studio"},"author":{"login":"dependabot","__typename":"Bot"}}}}}
EOF
      exit 0
      ;;
  esac
fi
echo "Service Unavailable"
echo "gh: HTTP 503" >&2
exit 1
`,
    );

    const depRes = spawnSync('bash', [PREPARE_SH], {
      cwd: checkoutDir,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: String(prNumber),
        HEAD_SHA: headSha,
        BASE_REF: 'main',
        RUNNER_TEMP: rtDep,
        PREPARE_REVIEW_RETRY_DELAYS: '0 0 0 0',
      },
    });
    assert.equal(depRes.status, 0, `expected exit 0 for dependabot fallback\nstderr:\n${depRes.stderr}`);
    const depPr = JSON.parse(readFileSync(join(rtDep, 'pr.json'), 'utf8'));
    assert.equal(depPr.user.login, 'dependabot[bot]');
    assert.equal(depPr.body, '');

    // Case B: Both REST (503) and GraphQL (errors) fail -> fail-closed non-zero exit
    const rtFail = join(work, 'rt-fail');
    mkdirSync(rtFail, { recursive: true });
    writeFakeGh(
      fakeBin,
      ghLog,
      `
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  echo '{"errors":[{"message":"upstream unavailable"}],"data":{"repository":{"pullRequest":null}}}'
  exit 0
fi
echo "Service Unavailable"
echo "gh: HTTP 503" >&2
exit 1
`,
    );

    const failRes = spawnSync('bash', [PREPARE_SH], {
      cwd: checkoutDir,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: String(prNumber),
        HEAD_SHA: headSha,
        BASE_REF: 'main',
        RUNNER_TEMP: rtFail,
        PREPARE_REVIEW_RETRY_DELAYS: '0 0 0 0',
      },
    });
    assert.notEqual(failRes.status, 0, 'must fail closed when both REST and GraphQL fail');
    assert.equal(existsSync(join(rtFail, 'chunks', 'manifest.json')), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('resolve-review-pr.mjs retries REST 503/non-JSON, falls back to GraphQL, and preserves Dependabot/same-repo validation', () => {
  const sha = '8ed00be52f51b5cf6292071cf5a6181f4affc8a5';
  const repo = 'signature-studio/signature-studio';

  // 1. Transient REST 503 + non-JSON succeeds on 3rd attempt with bounded backoff
  const sleeps1 = [];
  let restCalls1 = 0;
  const prRetry = fetchReviewPr(repo, 2736, {
    retryDelaysMs: [...DEFAULT_RETRY_DELAYS_MS],
    sleepFn: (ms) => sleeps1.push(ms),
    logFn: () => {},
    execGh: (args) => {
      assert.equal(args[0], 'api');
      assert.equal(args[1], `repos/${repo}/pulls/2736`);
      restCalls1 += 1;
      if (restCalls1 === 1) {
        const err = new Error('Command failed: gh api');
        err.stderr = 'gh: HTTP 503\n';
        throw err;
      }
      if (restCalls1 === 2) return 'Service Unavailable\n';
      return JSON.stringify({
        number: 2736,
        state: 'open',
        draft: false,
        user: { login: 'oc-worker-for-signature-studio[bot]' },
        head: { sha, repo: { full_name: repo } },
        base: { ref: 'main', repo: { full_name: repo } },
      });
    },
  });
  assert.equal(restCalls1, 3);
  assert.deepEqual(sleeps1, [2000, 4000]);
  assert.equal(validateReviewPr({ pr: prRetry, repo, expectedSha: sha, mode: 'auto-merge' }).mode, 'recheck');

  // 2. Persistent REST 503 (5 attempts) falls back to GraphQL and validates cleanly
  const sleeps2 = [];
  const logs2 = [];
  let restCalls2 = 0;
  let gqlCalls2 = 0;
  const prGql = fetchReviewPr(repo, 2736, {
    retryDelaysMs: [...DEFAULT_RETRY_DELAYS_MS],
    sleepFn: (ms) => sleeps2.push(ms),
    logFn: (m) => logs2.push(m),
    execGh: (args) => {
      if (args[1] === 'graphql') {
        gqlCalls2 += 1;
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 2736,
                state: 'OPEN',
                isDraft: false,
                headRefName: 'agent/issue-2735',
                headRefOid: sha,
                headRepository: { nameWithOwner: repo },
                baseRefName: 'main',
                baseRepository: { nameWithOwner: repo },
                author: { login: 'oc-worker-for-signature-studio', __typename: 'Bot' },
              },
            },
          },
        });
      }
      restCalls2 += 1;
      const err = new Error('gh: HTTP 503');
      err.stderr = 'gh: HTTP 503\n';
      throw err;
    },
  });
  assert.equal(restCalls2, 5);
  assert.equal(gqlCalls2, 1);
  assert.deepEqual(sleeps2, [2000, 4000, 8000, 12000]);
  assert.equal(logs2.length, 1);
  assert.equal(prGql.user.login, 'oc-worker-for-signature-studio[bot]');
  assert.deepEqual(validateReviewPr({ pr: prGql, repo, expectedSha: sha, mode: 'auto-merge' }), {
    ok: true,
    mode: 'recheck',
    prNumber: 2736,
    headSha: sha,
    baseRef: 'main',
  });

  // 3. Dependabot normalization in GraphQL fallback blocks review mode and allows auto-merge mode
  const depPr = normalizeGraphqlPr({
    number: 2799,
    state: 'OPEN',
    isDraft: false,
    headRefName: 'dependabot/npm/x',
    headRefOid: sha,
    headRepository: { nameWithOwner: repo },
    baseRefName: 'main',
    baseRepository: { nameWithOwner: repo },
    author: { login: 'dependabot', __typename: 'Bot' },
  });
  assert.equal(depPr.user.login, 'dependabot[bot]');
  assert.equal(validateReviewPr({ pr: depPr, repo, expectedSha: sha, mode: 'review' }).ok, false);
  assert.equal(validateReviewPr({ pr: depPr, repo, expectedSha: sha, mode: 'auto-merge' }).ok, true);

  // 4. Non-retryable HTTP 404 skips pointless REST retries and throws when GraphQL also fails
  const sleeps4 = [];
  let restCalls4 = 0;
  let gqlCalls4 = 0;
  assert.throws(
    () =>
      fetchReviewPr(repo, 999999, {
        retryDelaysMs: [...DEFAULT_RETRY_DELAYS_MS],
        sleepFn: (ms) => sleeps4.push(ms),
        logFn: () => {},
        execGh: (args) => {
          if (args[1] === 'graphql') {
            gqlCalls4 += 1;
            return JSON.stringify({ data: { repository: { pullRequest: null } } });
          }
          restCalls4 += 1;
          const err = new Error('gh: Not Found (HTTP 404)');
          err.stderr = 'gh: Not Found (HTTP 404)\n';
          throw err;
        },
      }),
    /failed to fetch PR #999999 via REST.*and GraphQL/,
  );
  assert.equal(restCalls4, 1);
  assert.equal(gqlCalls4, 3);
  assert.deepEqual(sleeps4, [2000, 4000]);
});

test('L-138 compliance: prepare-llm-review.sh and resolve-review-pr.mjs have zero explicit non-zero exits and zero raw gh-to-jq pipes', () => {
  const explicitExitRe =
    /(?:\bexit\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)|process\.exit\s*\(\s*(?!0\s*\))[^)]+\)|process\.exitCode\s*=\s*(?!0\b)[^;\n]+)/;
  const explicitShellReturnRe = /\breturn\s+(?!0(?:\s|$|[;&|})]))(?:"[^"]+"|'[^']+'|[^\s;#`]+)/;

  for (const filePath of [PREPARE_SH, RESOLVE_MJS]) {
    const isShell = filePath.endsWith('.sh');
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
      assert.equal(explicitExitRe.test(lines[i]), false, `${filePath}:${i + 1} violates L-138 exit rule: ${trimmed}`);
      if (isShell) {
        assert.equal(
          explicitShellReturnRe.test(lines[i]),
          false,
          `${filePath}:${i + 1} violates L-138 return rule: ${trimmed}`,
        );
      }
    }
  }

  const prepareSrc = readFileSync(PREPARE_SH, 'utf8');
  assert.equal(
    /gh\s+api[^\n]*\|\s*jq\b/.test(prepareSrc),
    false,
    'prepare-llm-review.sh must buffer gh api output instead of piping raw output into jq',
  );
});
