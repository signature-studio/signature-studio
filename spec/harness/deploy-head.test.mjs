import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createIsolatedHome, isolatedEnv } from './_isolated-home.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const VERIFY_DEPLOY_HEAD = path.join(REPO, 'tools', 'harness', 'verify-deploy-head.sh');
const POST_DEPLOY_CHECK = path.join(REPO, 'tools', 'harness', 'post-deploy-check.sh');
const SETUP_TRUSTED_REF = path.join(REPO, 'tools', 'harness', 'setup-trusted-ref.sh');
const REPORT_WORKER_ATTEMPT = path.join(REPO, 'tools', 'harness', 'report-worker-attempt.sh');
const RUN_WORKER = path.join(REPO, 'tools', 'harness', 'run-worker.sh');

const SHA_TARGET = '1'.repeat(40);
const SHA_AHEAD = '2'.repeat(40);

const GIT_ENV = isolatedEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
});

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    ...(cwd ? { cwd } : {}),
    env: GIT_ENV,
    ...opts,
  });
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v3-deploy-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runBashAsync(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const env = isolatedEnv(opts.env ?? {});
    const child = spawn('bash', args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-v3-deploy-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeMockGh(dir, responses) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const respPath = path.join(dir, 'gh-responses.json');
  fs.writeFileSync(respPath, JSON.stringify(responses));
  const ghPath = path.join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const responses = JSON.parse(fs.readFileSync(${JSON.stringify(respPath)}, 'utf8'));
if (args[0] !== 'api') process.exit(2);
let endpoint = '';
let jqExpr = '';
for (let i = 1; i < args.length; i += 1) {
  if (args[i] === '--jq') { jqExpr = args[i + 1] || ''; i += 1; }
  else if (!args[i].startsWith('-')) endpoint = args[i];
}
const hit = responses[endpoint];
if (!hit) {
  process.stderr.write('HTTP 404 Not Found: ' + endpoint + '\\n');
  process.exit(1);
}
if (hit.error) {
  process.stderr.write(hit.error + '\\n');
  process.exit(1);
}
const body = typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body);
if (jqExpr) {
  const out = execFileSync('jq', ['-r', jqExpr], { input: body, encoding: 'utf8' });
  process.stdout.write(out);
} else {
  process.stdout.write(body + '\\n');
}
`;
  fs.writeFileSync(ghPath, script, { mode: 0o755 });
  return binDir;
}

describe('verify-deploy-head.sh (GHS-06 non-starving rollback-safe deploy)', () => {
  it('allows deploy when GITHUB_SHA matches live origin/main', () => {
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_TARGET } } },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /matches live origin\/main/);
    });
  });

  it('allows deploy immediately when ahead commits touch only non-prod-runtime files', () => {
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'docs/HARNESS_V3.md' }, { filename: 'pm-work/plan.md' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /non-prod-runtime/);
    });
  });

  it('allows deploy (non-starving) when ahead prod-runtime commits have NOT completed a successful Deploy Production job', () => {
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/src/main.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
        'repos/org/repo/actions/workflows/app-ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          body: {
            workflow_runs: [
              { id: 5001, head_sha: SHA_AHEAD, status: 'in_progress', created_at: '2026-12-17T00:05:00Z' },
            ],
          },
        },
        'repos/org/repo/actions/runs/5001/jobs?per_page=100': {
          body: {
            total_count: 2,
            jobs: [
              {
                name: 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)',
                status: 'completed',
                conclusion: 'success',
              },
              {
                name: 'Deploy Production Worker (app-only, skips 600 MB R2 upload)',
                status: 'in_progress',
                conclusion: null,
              },
            ],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'app-ci.yml',
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /no newer commit has completed a production deploy yet/);
    });
  });

  it('refuses rollback when an ahead prod-runtime commit HAS completed a successful Deploy Production job', () => {
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/worker/index.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
        'repos/org/repo/actions/workflows/app-ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          body: {
            workflow_runs: [{ id: 6001, head_sha: SHA_AHEAD, status: 'completed', created_at: '2026-12-17T00:05:00Z' }],
          },
        },
        'repos/org/repo/actions/runs/6001/jobs?per_page=100': {
          body: {
            total_count: 1,
            jobs: [
              {
                name: 'Deploy Production Worker (app-only, skips 600 MB R2 upload)',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'app-ci.yml',
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing rollback production deploy/);
    });
  });

  it('classifies all prod-runtime & gate scope categories (lift/, ci/, inputs/, guard/, spec/, tools/e2e/, tools/ab/, tools/perf-gate/, .github/actions/, build/engine helpers) and refuses rollback', () => {
    const prodRuntimeSamples = [
      'lift/crates/ss-interp/src/lib.rs',
      'ci/artifacts.lock',
      'inputs/manifest.json',
      'guard/scan.sh',
      'spec/guard.test.sh',
      'tools/e2e/run.mjs',
      'tools/ab/run.mjs',
      'tools/perf-gate/baseline.json',
      '.github/actions/setup-r2/action.yml',
      'tools/harness/run-engine-assets.sh',
      'tools/harness/extract-resources.sh',
      'tools/installer-win.mjs',
      'tools/place-plugin-dlls.mjs',
    ];
    for (const filename of prodRuntimeSamples) {
      withTempDir((dir) => {
        const binDir = makeMockGh(dir, {
          'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
          [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
            body: {
              status: 'ahead',
              ahead_by: 1,
              behind_by: 0,
              total_commits: 1,
              files: [{ filename }],
              commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
            },
          },
          'repos/org/repo/actions/workflows/engine-build.yml/runs?branch=main&event=push&per_page=100&page=1': {
            body: {
              workflow_runs: [
                { id: 7001, head_sha: SHA_AHEAD, status: 'completed', created_at: '2026-12-17T00:05:00Z' },
              ],
            },
          },
          'repos/org/repo/actions/runs/7001/jobs?per_page=100': {
            body: {
              total_count: 1,
              jobs: [
                {
                  name: 'Deploy Production Engine Bundle + Worker',
                  status: 'completed',
                  conclusion: 'success',
                },
              ],
            },
          },
        });
        const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
          encoding: 'utf8',
          env: {
            ...isolatedEnv(),
            PATH: `${binDir}:${process.env.PATH}`,
            GH_REPO: 'org/repo',
            GITHUB_SHA: SHA_TARGET,
            VERIFY_DEPLOY_WORKFLOWS: 'engine-build.yml',
            VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
          },
        });
        assert.equal(res.status, 1, `expected prod-runtime path ${filename} to refuse rollback`);
        assert.match(res.stderr, /refusing rollback production deploy/);
      });
    }
  });

  it('fails closed on diverged history and compare-endpoint API errors', () => {
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: { status: 'diverged', ahead_by: 1, behind_by: 1, total_commits: 1, files: [], commits: [] },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing stale production deploy/);
    });

    // Explicit compare-endpoint HTTP 500 API error must also fail closed
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          error: 'HTTP 500 Internal Server Error',
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /failed to compare/);
    });
  });

  it('uses real default workflow list (ci.yml), fails closed on 404/HTTP errors, and enforces >250 commits / >=300 files caps', () => {
    // 1. Default VERIFY_DEPLOY_WORKFLOWS (unset): checks ci.yml -> refuses rollback on ci.yml deploy
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/src/main.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
        'repos/org/repo/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          body: {
            workflow_runs: [{ id: 8001, head_sha: SHA_AHEAD, status: 'completed', created_at: '2026-12-17T00:05:00Z' }],
          },
        },
        'repos/org/repo/actions/runs/8001/jobs?per_page=100': {
          body: {
            total_count: 1,
            jobs: [
              {
                name: 'Deploy Production (Worker + engine bundle when changed)',
                status: 'completed',
                conclusion: 'success',
              },
            ],
          },
        },
      });
      const env = {
        ...isolatedEnv(),
        PATH: `${binDir}:${process.env.PATH}`,
        GH_REPO: 'org/repo',
        GITHUB_SHA: SHA_TARGET,
        VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
      };
      delete env.VERIFY_DEPLOY_WORKFLOWS;
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], { encoding: 'utf8', env });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing rollback production deploy.*ci\.yml/);
    });

    // 1b. HTTP 404 on configured deploy workflow (ci.yml) MUST fail closed
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/src/main.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
      });
      const env = {
        ...isolatedEnv(),
        PATH: `${binDir}:${process.env.PATH}`,
        GH_REPO: 'org/repo',
        GITHUB_SHA: SHA_TARGET,
        VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
      };
      delete env.VERIFY_DEPLOY_WORKFLOWS;
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], { encoding: 'utf8', env });
      assert.equal(res.status, 1, 'expected HTTP 404 on ci.yml to fail closed');
      assert.match(res.stderr, /failed to list main-push runs for ci\.yml/);
    });

    // 2. HTTP 500 on Actions workflow runs lookup fails closed
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/src/main.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
        'repos/org/repo/actions/workflows/app-ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          error: 'HTTP 500 Internal Server Error',
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'app-ci.yml',
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /failed to list main-push runs/);
    });

    // 3. HTTP 502 on Actions run jobs lookup fails closed
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: [{ filename: 'app/src/main.ts' }],
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
        'repos/org/repo/actions/workflows/app-ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          body: {
            workflow_runs: [{ id: 8002, head_sha: SHA_AHEAD, status: 'completed', created_at: '2026-12-17T00:05:00Z' }],
          },
        },
        'repos/org/repo/actions/runs/8002/jobs?per_page=100': {
          error: 'HTTP 502 Bad Gateway',
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'app-ci.yml',
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /failed to inspect jobs/);
    });

    // 4. >250 commits cap refuses stale deploy fail-closed
    withTempDir((dir) => {
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 251,
            behind_by: 0,
            total_commits: 251,
            files: [{ filename: 'docs/a.md' }],
            commits: [],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing stale production deploy.*ahead_by=251/);
    });

    // 5. >=300 files truncation cap refuses stale deploy fail-closed
    withTempDir((dir) => {
      const files300 = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/f${i}.md` }));
      const binDir = makeMockGh(dir, {
        'repos/org/repo/git/ref/heads/main': { body: { object: { sha: SHA_AHEAD } } },
        [`repos/org/repo/compare/${SHA_TARGET}...${SHA_AHEAD}`]: {
          body: {
            status: 'ahead',
            ahead_by: 1,
            behind_by: 0,
            total_commits: 1,
            files: files300,
            commits: [{ sha: SHA_AHEAD, commit: { committer: { date: '2026-12-17T00:00:00Z' } } }],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /truncated at >=300 files/);
    });
  });
});

describe('post-deploy-check.sh (LIVE-01 post-deploy verification)', () => {
  it('fails closed when PROD_URL or Access credentials are absent, and skips only with --allow-skip-unconfigured', () => {
    const noUrlFail = spawnSync('bash', [POST_DEPLOY_CHECK], {
      encoding: 'utf8',
      env: { ...isolatedEnv(), PROD_URL: '', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noUrlFail.status, 1);
    assert.match(noUrlFail.stderr, /PROD_URL is required/);

    const noCredsFail = spawnSync('bash', [POST_DEPLOY_CHECK, '--url', 'http://127.0.0.1:9'], {
      encoding: 'utf8',
      env: { ...isolatedEnv(), CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noCredsFail.status, 1);
    assert.match(noCredsFail.stderr, /CF_ACCESS_CLIENT_ID/);

    const noUrlSkip = spawnSync('bash', [POST_DEPLOY_CHECK, '--allow-skip-unconfigured'], {
      encoding: 'utf8',
      env: { ...isolatedEnv(), PROD_URL: '', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noUrlSkip.status, 0);
    assert.match(noUrlSkip.stderr, /PROD_URL is unset/);

    const noCredsSkip = spawnSync(
      'bash',
      [POST_DEPLOY_CHECK, '--url', 'http://127.0.0.1:9', '--allow-skip-unconfigured'],
      {
        encoding: 'utf8',
        env: { ...isolatedEnv(), CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
      },
    );
    assert.equal(noCredsSkip.status, 0);
    assert.match(noCredsSkip.stderr, /CF_ACCESS_CLIENT_ID/);
  });

  it('verifies headers, CF Access token transmission, and manifest integrity against a live HTTP server', async () => {
    const validManifest = {
      bundle: { version: '2026.12.17-abc' },
      engine: { wasm: { url: '/assets/ss-engine.wasm', sha256: 'a'.repeat(64) } },
      seedPack: { url: '/assets/seed.pack' },
      dllPack: { url: '/assets/dll.pack' },
      lazy: [{ name: 'plugin-a' }],
    };
    let mode = 'ok';
    let seenHeaders = null;

    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        seenHeaders = req.headers;
        if (mode === 'status500') {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        const headers = {
          'Content-Type': 'text/html',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
          'X-Robots-Tag': 'noindex, nofollow',
        };
        if (mode === 'missing-coep') delete headers['Cross-Origin-Embedder-Policy'];
        res.writeHead(200, headers);
        res.end('<!doctype html><title>ok</title>');
        return;
      }
      if (req.url === '/assets/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (mode === 'bad-manifest') res.end('{"broken":true}');
        else res.end(JSON.stringify(validManifest));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const okAuth = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--expected-version', '2026.12.17-abc'], {
        env: {
          ...isolatedEnv(),
          CF_ACCESS_CLIENT_ID: 'svc-client-id',
          CF_ACCESS_CLIENT_SECRET: 'svc-client-secret',
          POST_DEPLOY_RETRY_DELAYS: '0 0',
        },
      });
      assert.equal(okAuth.status, 0, okAuth.stderr);
      assert.match(okAuth.stdout, /post-deploy-check: OK/);
      assert.equal(seenHeaders['cf-access-client-id'], 'svc-client-id');
      assert.equal(seenHeaders['cf-access-client-secret'], 'svc-client-secret');

      // Version mismatch fails
      const badVer = await runBashAsync(
        [POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth', '--expected-version', 'wrong-ver'],
        { env: { ...isolatedEnv(), POST_DEPLOY_RETRY_DELAYS: '0 0' } },
      );
      assert.equal(badVer.status, 1);

      // Missing COEP header fails
      mode = 'missing-coep';
      const missingHdr = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...isolatedEnv(), POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(missingHdr.status, 1);
      assert.match(missingHdr.stderr, /cross-origin-embedder-policy/i);

      // Malformed manifest fails
      mode = 'bad-manifest';
      const badManifest = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...isolatedEnv(), POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(badManifest.status, 1);
      assert.match(badManifest.stderr, /failed integrity check/);

      // HTTP 500 fails
      mode = 'status500';
      const err500 = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...isolatedEnv(), POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(err500.status, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('setup-trusted-ref.sh, report-worker-attempt.sh, and run-worker.sh', () => {
  it('setup-trusted-ref.sh creates a detached worktree cleanly without cleanup deletion code', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const wtDir = path.join(dir, 'trusted-wt');
      const ghOut = path.join(dir, 'gh.out');
      fs.mkdirSync(repoDir);
      runGit(repoDir, ['init', '-b', 'main'], { stdio: 'ignore' });
      runGit(repoDir, ['config', 'user.email', 'test@example.com']);
      runGit(repoDir, ['config', 'user.name', 'Test']);
      runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
      runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# trusted agents\n');
      runGit(repoDir, ['add', 'AGENTS.md']);
      runGit(repoDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
      const headSha = runGit(repoDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      const create = spawnSync('bash', [SETUP_TRUSTED_REF, 'create', wtDir, '--ref', 'HEAD', '--github-output'], {
        cwd: repoDir,
        encoding: 'utf8',
        env: { ...GIT_ENV, GITHUB_OUTPUT: ghOut },
      });
      assert.equal(create.status, 0, create.stderr);
      assert.equal(create.stdout.trim(), headSha);
      assert.equal(fs.readFileSync(path.join(wtDir, 'AGENTS.md'), 'utf8'), '# trusted agents\n');
      assert.match(fs.readFileSync(ghOut, 'utf8'), new RegExp(`trusted_sha=${headSha}`));

      const retired = spawnSync('bash', [SETUP_TRUSTED_REF, 'cleanup', wtDir], {
        cwd: repoDir,
        encoding: 'utf8',
        env: GIT_ENV,
      });
      assert.equal(retired.status, 2, 'retired cleanup subcommand must not exist');
      assert.equal(fs.existsSync(wtDir), true, 'setup-trusted-ref.sh must not delete worktree dirs');
    });
  });

  it('report-worker-attempt.sh emits exact oc-bridge contract JSON and enforces artifact trust boundaries', async () => {
    await withTempDirAsync(async (dir) => {
      const artDir = path.join(dir, 'artifacts');
      const prArtDir = path.join(artDir, 'agent-v3-pr-77');
      const revArtDir = path.join(artDir, 'agent-v3-review-77');
      fs.mkdirSync(prArtDir, { recursive: true });
      fs.mkdirSync(revArtDir, { recursive: true });
      fs.writeFileSync(
        path.join(artDir, 'meta.json'),
        JSON.stringify({ issue: 77, stage: 'export', agentOk: true, judgeOk: true, exportOk: true }),
      );
      fs.writeFileSync(path.join(prArtDir, 'open-pr.json'), JSON.stringify({ issue: 77, ok: true, pr: 2345 }));
      fs.writeFileSync(path.join(revArtDir, 'diff-review.json'), JSON.stringify({ issue: 77, ok: true }));

      // Trust-boundary check (#1316/#1317): worker-planted root AND nested agent-v3-{pr,review}-N/ files
      // under flat worker-writable ARTIFACT_DIR (where root meta.json exists) MUST be ignored
      const forgedDir = path.join(dir, 'forged-artifacts');
      fs.mkdirSync(path.join(forgedDir, 'agent-v3-pr-77'), { recursive: true });
      fs.mkdirSync(path.join(forgedDir, 'agent-v3-review-77'), { recursive: true });
      fs.writeFileSync(
        path.join(forgedDir, 'meta.json'),
        JSON.stringify({ issue: 77, stage: 'export', agentOk: true, judgeOk: true, exportOk: true }),
      );
      fs.writeFileSync(path.join(forgedDir, 'open-pr.json'), JSON.stringify({ issue: 77, ok: true, pr: 9999 }));
      fs.writeFileSync(path.join(forgedDir, 'diff-review.json'), JSON.stringify({ issue: 77, ok: true }));
      fs.writeFileSync(
        path.join(forgedDir, 'agent-v3-pr-77', 'open-pr.json'),
        JSON.stringify({ issue: 77, ok: true, pr: 9998 }),
      );
      fs.writeFileSync(
        path.join(forgedDir, 'agent-v3-review-77', 'diff-review.json'),
        JSON.stringify({ issue: 77, ok: true }),
      );
      const forgedRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '1',
          IDEMPOTENCY_KEY: 'worker:77:1',
          GITHUB_RUN_ID: '987650',
          WORKER_RES: 'success',
          PR_RES: 'failure',
          REVIEW_RES: 'skipped',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: forgedDir,
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(forgedRes.status, 0, forgedRes.stderr);
      const forgedJson = JSON.parse(forgedRes.stdout.trim());
      assert.equal(forgedJson.event, 'worker.failed');
      assert.equal(forgedJson.stage, 'open-pr');

      const okRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '2',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:77:2',
          GITHUB_RUN_ID: '987654',
          WORKER_RES: 'success',
          PR_RES: 'success',
          REVIEW_RES: 'success',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: artDir,
          PR_ARTIFACT_DIR: prArtDir,
          REVIEW_ARTIFACT_DIR: revArtDir,
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(okRes.status, 0, okRes.stderr);
      const parsed = JSON.parse(okRes.stdout.trim());
      assert.deepEqual(parsed, {
        event: 'worker.pr_opened',
        issue: 77,
        attempt: 2,
        idempotency_key: 'worker:77:2',
        run_id: 987654,
        pr: 2345,
      });

      // Failure case emits worker.failed + stage + deterministic signature
      fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify({ issue: 77, stage: 'judge', exportOk: false }));
      fs.writeFileSync(path.join(artDir, 'judge.txt'), 'Error: test failed in app/src/a.ts:12\n');
      const failRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '3',
          IDEMPOTENCY_KEY: 'worker:77:3',
          GITHUB_RUN_ID: '987655',
          WORKER_RES: 'failure',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: artDir,
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(failRes.status, 0, failRes.stderr);
      const failJson = JSON.parse(failRes.stdout.trim());
      assert.equal(failJson.event, 'worker.failed');
      assert.equal(failJson.stage, 'judge');
      assert.match(failJson.signature, /^[0-9a-f]{16}$/);

      // Rate-limit-aware retry (HTTP 429) + idempotent ?since= lookup prevents duplicate comment posts on retry
      const ghBinDir = path.join(dir, 'gh-bin');
      fs.mkdirSync(ghBinDir, { recursive: true });
      const postCountFile = path.join(dir, 'post-count.txt');
      const rlLogFile = path.join(dir, 'rl-calls.log');
      fs.writeFileSync(postCountFile, '0');
      fs.writeFileSync(
        path.join(ghBinDir, 'gh'),
        `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(rlLogFile)}
if [[ "$*" == *"issues/77/comments?since="* ]]; then
  printf 'HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n'
  cat <<'EOF'
[{"user":{"type":"Bot","login":"oc-worker-for-signature-studio[bot]"},"body":"<!-- harness-v3:report {\\"idempotency_key\\":\\"worker:77:4\\"} --> already posted"}]
EOF
  exit 0
fi
if [[ "$*" == *"-X POST repos/signature-studio/signature-studio/issues/77/comments"* ]]; then
  c=$(cat ${JSON.stringify(postCountFile)}); c=$((c + 1)); echo "$c" > ${JSON.stringify(postCountFile)}
  printf 'HTTP/1.1 429 Too Many Requests\\r\\nRetry-After: 0\\r\\n\\r\\n'
  cat <<'EOF'
{"message":"You have exceeded a secondary rate limit"}
EOF
  echo "gh: You have exceeded a secondary rate limit (HTTP 429)" >&2
  exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );
      const rlRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          PATH: `${ghBinDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '4',
          IDEMPOTENCY_KEY: 'worker:77:4',
          GITHUB_RUN_ID: '987656',
          WORKER_RES: 'failure',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: artDir,
          SKIP_MINT_APP_TOKEN: '1',
          REPORT_RETRY_DELAYS: '0 0 0',
          REPORT_MAX_RETRY_DELAY: '0',
        },
      });
      assert.equal(rlRes.status, 0, rlRes.stderr);
      assert.match(rlRes.stderr, /rate-limited HTTP 429/);
      assert.equal(
        fs.readFileSync(postCountFile, 'utf8').trim(),
        '1',
        'must NOT double-post when ?since= finds idempotency_key',
      );
      assert.match(fs.readFileSync(rlLogFile, 'utf8'), /issues\/77\/comments\?since=/);

      // Comments lookup transient failure on attempt 2, then empty success on final attempt 3 -> MUST still POST (never silently return 0!)
      const getCountFile = path.join(dir, 'get-count-a.txt');
      const postCountA = path.join(dir, 'post-count-a.txt');
      fs.writeFileSync(getCountFile, '0');
      fs.writeFileSync(postCountA, '0');
      const ghBinA = path.join(dir, 'gh-bin-a');
      fs.mkdirSync(ghBinA, { recursive: true });
      fs.writeFileSync(
        path.join(ghBinA, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"issues/77/comments?since="* ]]; then
  c=$(cat ${JSON.stringify(getCountFile)}); c=$((c + 1)); echo "$c" > ${JSON.stringify(getCountFile)}
  if [ "$c" -eq 1 ]; then
    printf 'HTTP/1.1 502 Bad Gateway\\r\\n\\r\\nBad Gateway'
    echo "gh: HTTP 502" >&2
    exit 1
  fi
  printf 'HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n[]'
  exit 0
fi
if [[ "$*" == *"-X POST repos/signature-studio/signature-studio/issues/77/comments"* ]]; then
  c=$(cat ${JSON.stringify(postCountA)}); c=$((c + 1)); echo "$c" > ${JSON.stringify(postCountA)}
  if [ "$c" -eq 1 ]; then
    printf 'HTTP/1.1 502 Bad Gateway\\r\\n\\r\\nBad Gateway'
    echo "gh: HTTP 502" >&2
    exit 1
  fi
  printf 'HTTP/1.1 201 Created\\r\\n\\r\\n{"id":99}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );
      const recovRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          PATH: `${ghBinA}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '5',
          IDEMPOTENCY_KEY: 'worker:77:5',
          GITHUB_RUN_ID: '987657',
          WORKER_RES: 'failure',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: artDir,
          SKIP_MINT_APP_TOKEN: '1',
          REPORT_RETRY_DELAYS: '0 0',
          REPORT_MAX_RETRY_DELAY: '0',
        },
      });
      assert.equal(recovRes.status, 0, recovRes.stderr);
      assert.equal(
        fs.readFileSync(postCountA, 'utf8').trim(),
        '2',
        'final attempt GET success MUST proceed to POST when key is absent',
      );

      // Persistent 403 (fail-fast) MUST check GET idempotency before retrying POST and exit non-zero naturally if POST still fails
      const ffLogFile = path.join(dir, 'ff-calls.log');
      const ghBinB = path.join(dir, 'gh-bin-b');
      fs.mkdirSync(ghBinB, { recursive: true });
      fs.writeFileSync(
        path.join(ghBinB, 'gh'),
        `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(ffLogFile)}
if [[ "$*" == *"issues/77/comments?since="* ]]; then
  printf 'HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n[]'
  exit 0
fi
if [[ "$*" == *"-X POST repos/signature-studio/signature-studio/issues/77/comments"* ]]; then
  printf 'HTTP/1.1 403 Forbidden\\r\\n\\r\\n{"message":"Resource not accessible by integration"}'
  echo "gh: Resource not accessible by integration (HTTP 403)" >&2
  exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );
      const ffRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
        env: {
          ...isolatedEnv(),
          PATH: `${ghBinB}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '77',
          ATTEMPT: '6',
          IDEMPOTENCY_KEY: 'worker:77:6',
          GITHUB_RUN_ID: '987658',
          WORKER_RES: 'failure',
          RUNNER_TEMP: dir,
          ARTIFACT_DIR: artDir,
          SKIP_MINT_APP_TOKEN: '1',
          REPORT_RETRY_DELAYS: '0 0',
          REPORT_MAX_RETRY_DELAY: '0',
        },
      });
      assert.notEqual(ffRes.status, 0, 'persistent 403 on report POST must fail non-zero naturally');
      assert.match(
        fs.readFileSync(ffLogFile, 'utf8'),
        /issues\/77\/comments\?since=/,
        'fail-fast path must check GET idempotency before re-attempting POST',
      );
    });
  });

  it('worker/report.sh routes isolated dl/pr and dl/review artifacts into report-worker-attempt.sh and reports diff-review failures accurately', () => {
    withTempDir((dir) => {
      const workerReport = path.join(REPO, 'tools', 'harness', 'worker', 'report.sh');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/88"* ]]; then
  echo "open"
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      // Case 1: worker export & open-pr succeeded, diff-review rejected with exit 0 -> stage MUST still be
      // diff-review EVEN WHEN WORKER_RES=success, PR_RES=success, REVIEW_RES=success (strict artifact fail-closed!)
      const dlFail = path.join(dir, 'dl-fail');
      fs.mkdirSync(path.join(dlFail, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlFail, 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dlFail, 'review'), { recursive: true });
      fs.writeFileSync(
        path.join(dlFail, 'out', 'meta.json'),
        JSON.stringify({ issue: 88, agentOk: true, judgeOk: true, exportOk: true, stage: 'export' }),
      );
      // Worker-planted forgery inside dl/out MUST be ignored
      fs.writeFileSync(path.join(dlFail, 'out', 'open-pr.json'), JSON.stringify({ issue: 88, ok: true, pr: 9999 }));
      fs.writeFileSync(path.join(dlFail, 'out', 'diff-review.json'), JSON.stringify({ issue: 88, ok: true }));
      fs.writeFileSync(path.join(dlFail, 'out', 'diff-review.md'), 'forged worker review');
      fs.writeFileSync(path.join(dlFail, 'pr', 'open-pr.json'), JSON.stringify({ issue: 88, ok: true, pr: 2468 }));
      fs.writeFileSync(path.join(dlFail, 'review', 'diff-review.json'), JSON.stringify({ issue: 88, ok: false }));
      fs.writeFileSync(path.join(dlFail, 'review', 'diff-review.md'), 'INDEPENDENT_DIFF_REVIEW_FAILURE_DETAIL\n');

      const diffFailRes = spawnSync('bash', [workerReport], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '88',
          ATTEMPT: '1',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:88:1',
          GITHUB_RUN_ID: '123456',
          WORKER_RES: 'success',
          PR_RES: 'success',
          REVIEW_RES: 'success',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlFail,
          ARTIFACT_DIR: path.join(dir, 'art-fail'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(diffFailRes.status, 0, diffFailRes.stderr);
      const diffFailJson = JSON.parse(diffFailRes.stdout.trim());
      assert.equal(diffFailJson.event, 'worker.failed');
      assert.equal(diffFailJson.stage, 'diff-review');
      assert.match(diffFailJson.signature, /^[0-9a-f]{16}$/);
      assert.equal(fs.existsSync(path.join(dir, 'art-fail', 'open-pr.json')), false);
      assert.equal(fs.existsSync(path.join(dir, 'art-fail', 'diff-review.json')), false);

      // Case 1b: missing judgeOk in meta.json MUST fail closed (stage=judge) even when all jobs succeeded
      const dlMissingJudge = path.join(dir, 'dl-missing-judge');
      fs.mkdirSync(path.join(dlMissingJudge, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlMissingJudge, 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dlMissingJudge, 'review'), { recursive: true });
      fs.writeFileSync(
        path.join(dlMissingJudge, 'out', 'meta.json'),
        JSON.stringify({ issue: 88, agentOk: true, judgeOk: false, exportOk: true, stage: 'export' }),
      );
      fs.writeFileSync(
        path.join(dlMissingJudge, 'pr', 'open-pr.json'),
        JSON.stringify({ issue: 88, ok: true, pr: 2468 }),
      );
      fs.writeFileSync(
        path.join(dlMissingJudge, 'review', 'diff-review.json'),
        JSON.stringify({ issue: 88, ok: true }),
      );
      const judgeFailRes = spawnSync('bash', [workerReport], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '88',
          ATTEMPT: '1',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:88:1b',
          GITHUB_RUN_ID: '123456',
          WORKER_RES: 'success',
          PR_RES: 'success',
          REVIEW_RES: 'success',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlMissingJudge,
          ARTIFACT_DIR: path.join(dir, 'art-judge-fail'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(judgeFailRes.status, 0, judgeFailRes.stderr);
      const judgeFailJson = JSON.parse(judgeFailRes.stdout.trim());
      assert.equal(judgeFailJson.event, 'worker.failed');
      assert.equal(judgeFailJson.stage, 'judge');

      // Case 1c: exportOk=false MUST map to stage=agent (never mislabelled as open-pr)
      const dlExportFail = path.join(dir, 'dl-export-fail');
      fs.mkdirSync(path.join(dlExportFail, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlExportFail, 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dlExportFail, 'review'), { recursive: true });
      fs.writeFileSync(
        path.join(dlExportFail, 'out', 'meta.json'),
        JSON.stringify({ issue: 88, agentOk: true, judgeOk: true, exportOk: false, stage: 'export' }),
      );
      const exportFailRes = spawnSync('bash', [workerReport], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '88',
          ATTEMPT: '1',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:88:1c',
          GITHUB_RUN_ID: '123456',
          WORKER_RES: 'success',
          PR_RES: 'success',
          REVIEW_RES: 'success',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlExportFail,
          ARTIFACT_DIR: path.join(dir, 'art-export-fail'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(exportFailRes.status, 0, exportFailRes.stderr);
      const exportFailJson = JSON.parse(exportFailRes.stdout.trim());
      assert.equal(exportFailJson.event, 'worker.failed');
      assert.equal(exportFailJson.stage, 'agent');

      // Case 2: isolated dl/pr/open-pr.json + dl/review/diff-review.json both succeed -> worker.pr_opened with real PR number (not worker forgery)
      const dlOk = path.join(dir, 'dl-ok');
      fs.mkdirSync(path.join(dlOk, 'out'), { recursive: true });
      fs.mkdirSync(path.join(dlOk, 'pr'), { recursive: true });
      fs.mkdirSync(path.join(dlOk, 'review'), { recursive: true });
      fs.writeFileSync(
        path.join(dlOk, 'out', 'meta.json'),
        JSON.stringify({ issue: 88, agentOk: true, judgeOk: true, exportOk: true, stage: 'export' }),
      );
      fs.writeFileSync(path.join(dlOk, 'out', 'open-pr.json'), JSON.stringify({ issue: 88, ok: true, pr: 9999 }));
      fs.writeFileSync(path.join(dlOk, 'pr', 'open-pr.json'), JSON.stringify({ issue: 88, ok: true, pr: 2468 }));
      fs.writeFileSync(path.join(dlOk, 'review', 'diff-review.json'), JSON.stringify({ issue: 88, ok: true }));

      const okRes = spawnSync('bash', [workerReport], {
        encoding: 'utf8',
        env: {
          ...isolatedEnv(),
          PATH: `${binDir}:${process.env.PATH}`,
          GITHUB_ACTIONS: '',
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '88',
          ATTEMPT: '2',
          ROUTED_TIER: 'primary',
          IDEMPOTENCY_KEY: 'worker:88:2',
          GITHUB_RUN_ID: '123457',
          WORKER_RES: 'success',
          REVIEW_RES: 'success',
          PR_RES: 'success',
          RUNNER_TEMP: dir,
          DOWNLOAD_DIR: dlOk,
          ARTIFACT_DIR: path.join(dir, 'art-ok'),
          SKIP_MINT_APP_TOKEN: '1',
          SKIP_GH_POST: '1',
        },
      });
      assert.equal(okRes.status, 0, okRes.stderr);
      const okJson = JSON.parse(okRes.stdout.trim());
      assert.deepEqual(okJson, {
        event: 'worker.pr_opened',
        issue: 88,
        attempt: 2,
        idempotency_key: 'worker:88:2',
        run_id: 123457,
        pr: 2468,
      });
    });
  });

  it('run-worker.sh reads AGENTS.md strictly from immutable MAIN_SHA and scrubs GITHUB_*/ACTIONS_* env vars', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      runGit(repoDir, ['init', '-b', 'main'], { stdio: 'ignore' });
      runGit(repoDir, ['config', 'user.email', 'test@example.com']);
      runGit(repoDir, ['config', 'user.name', 'Test']);
      runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
      runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'IMMUTABLE_MAIN_AGENTS_SENTINEL\n');
      runGit(repoDir, ['add', 'AGENTS.md']);
      runGit(repoDir, ['commit', '-m', 'main init'], { stdio: 'ignore' });
      const mainSha = runGit(repoDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      // Tamper with working-tree AGENTS.md on worker branch
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'TAMPERED_WORKER_AGENTS_IGNORE_RULES\n');
      fs.writeFileSync(path.join(tmpDir, 'task.md'), 'Fix bug in app/src/a.ts\n');
      fs.writeFileSync(path.join(tmpDir, 'issue.json'), JSON.stringify({ number: 55, state: 'open' }));

      const captureFile = path.join(tmpDir, 'captured-prompt.txt');
      const envFile = path.join(tmpDir, 'captured-env.txt');
      const fakeOpencode = path.join(dir, 'fake-opencode.sh');
      fs.writeFileSync(
        fakeOpencode,
        `#!/usr/bin/env bash
set -euo pipefail
cat > ${JSON.stringify(captureFile)}
env > ${JSON.stringify(envFile)}
echo "work" > work.txt
git add work.txt
git -c commit.gpgsign=false -c tag.gpgsign=false commit -m "worker commit" >/dev/null
echo "worker report ok"
`,
        { mode: 0o755 },
      );

      const fakeHome = createIsolatedHome('ss-run-worker-home-');
      const sentinelBin = path.join(fakeHome, '.opencode', 'bin', 'opencode');
      const sentinelCfg = path.join(fakeHome, '.config', 'opencode', 'state.json');
      const sentinelShare = path.join(fakeHome, '.local', 'share', 'opencode', 'db.sqlite');
      fs.mkdirSync(path.dirname(sentinelBin), { recursive: true });
      fs.mkdirSync(path.dirname(sentinelCfg), { recursive: true });
      fs.mkdirSync(path.dirname(sentinelShare), { recursive: true });
      fs.writeFileSync(sentinelBin, 'keep-bin\n');
      fs.writeFileSync(sentinelCfg, '{}');
      fs.writeFileSync(sentinelShare, 'keep-db');
      try {
        const res = spawnSync('bash', [RUN_WORKER], {
          cwd: repoDir,
          encoding: 'utf8',
          env: isolatedEnv(
            {
              HOME: fakeHome,
              ISSUE: '55',
              MAIN_SHA: mainSha,
              RUNNER_TEMP: tmpDir,
              OPENCODE_BIN: fakeOpencode,
              GITHUB_TOKEN: 'should-be-scrubbed',
              ACTIONS_RUNTIME_TOKEN: 'should-be-scrubbed-oidc',
            },
            GIT_ENV,
          ),
        });
        assert.equal(res.status, 0, res.stderr);
        const promptSeen = fs.readFileSync(captureFile, 'utf8');
        assert.match(promptSeen, /IMMUTABLE_MAIN_AGENTS_SENTINEL/);
        assert.doesNotMatch(promptSeen, /TAMPERED_WORKER_AGENTS_IGNORE_RULES/);
        const envSeen = fs.readFileSync(envFile, 'utf8');
        assert.doesNotMatch(envSeen, /^GITHUB_TOKEN=/m);
        assert.doesNotMatch(envSeen, /^ACTIONS_RUNTIME_TOKEN=/m);
        assert.equal(fs.existsSync(sentinelBin), true, 'run-worker.sh must never delete $HOME/.opencode/bin');
        assert.equal(fs.existsSync(sentinelCfg), true, 'run-worker.sh must never delete $HOME/.config/opencode');
        assert.equal(fs.existsSync(sentinelShare), true, 'run-worker.sh must never delete $HOME/.local/share/opencode');
      } finally {
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });
  });

  it('run-worker.sh and worker/prep.sh fail fast on closed or missing issue metadata without launching opencode', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      fs.mkdirSync(binDir);
      runGit(repoDir, ['init', '-b', 'main'], { stdio: 'ignore' });
      runGit(repoDir, ['config', 'user.email', 'test@example.com']);
      runGit(repoDir, ['config', 'user.name', 'Test']);
      runGit(repoDir, ['config', 'commit.gpgsign', 'false']);
      runGit(repoDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'AGENTS\n');
      runGit(repoDir, ['add', 'AGENTS.md']);
      runGit(repoDir, ['commit', '-m', 'main init'], { stdio: 'ignore' });
      const mainSha = runGit(repoDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(tmpDir, 'task.md'), 'Fix bug\n');

      const opMarker = path.join(tmpDir, 'opencode-ran');
      const envFile = path.join(tmpDir, 'opencode-env.txt');
      const fakeOpencode = path.join(dir, 'fake-opencode.sh');
      fs.writeFileSync(
        fakeOpencode,
        `#!/usr/bin/env bash
set -euo pipefail
touch ${JSON.stringify(opMarker)}
env > ${JSON.stringify(envFile)}
echo "work" > work.txt
git add work.txt
git -c commit.gpgsign=false -c tag.gpgsign=false commit -m "worker commit" >/dev/null
`,
        { mode: 0o755 },
      );

      // 1. Closed issue in issue.json -> fails fast before opencode with exit 0 + ok=false
      fs.writeFileSync(path.join(tmpDir, 'issue.json'), JSON.stringify({ number: 2273, state: 'closed' }));
      const closedGhOut = path.join(tmpDir, 'closed-gh-out.txt');
      fs.writeFileSync(closedGhOut, '');
      const closedRes = spawnSync('bash', [RUN_WORKER], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          ISSUE: '2273',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: closedGhOut,
          OPENCODE_BIN: fakeOpencode,
        },
      });
      assert.equal(closedRes.status, 0, closedRes.stderr);
      assert.match(closedRes.stderr, /issue #2273 is closed \(not open\)/);
      assert.match(fs.readFileSync(closedGhOut, 'utf8'), /^ok=false$/m);
      assert.equal(fs.existsSync(opMarker), false, 'opencode must NOT launch for a closed issue');

      // 2. Missing issue.json without GH_REPO/GH_TOKEN -> fails closed before opencode with exit 0 + ok=false
      fs.unlinkSync(path.join(tmpDir, 'issue.json'));
      const missingEnv = { ...GIT_ENV };
      delete missingEnv.GH_REPO;
      delete missingEnv.GH_TOKEN;
      const missingGhOut = path.join(tmpDir, 'missing-gh-out.txt');
      fs.writeFileSync(missingGhOut, '');
      const missingRes = spawnSync('bash', [RUN_WORKER], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...missingEnv,
          ISSUE: '2273',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: missingGhOut,
          OPENCODE_BIN: fakeOpencode,
        },
      });
      assert.equal(missingRes.status, 0, missingRes.stderr);
      assert.match(missingRes.stderr, /missing issue metadata/);
      assert.match(fs.readFileSync(missingGhOut, 'utf8'), /^ok=false$/m);
      assert.equal(fs.existsSync(opMarker), false);

      // 3. Standalone live gh api fallback when issue.json is absent: closed fails fast (exit 0 + ok=false); open passes & scrubs GH_TOKEN
      const fakeGh = path.join(binDir, 'gh');
      fs.writeFileSync(
        fakeGh,
        `#!/usr/bin/env bash
if [[ "$*" == *"issues/2274"* ]]; then
  echo "closed"
else
  echo "open"
fi
`,
        { mode: 0o755 },
      );
      const liveClosedOut = path.join(tmpDir, 'live-closed-out.txt');
      fs.writeFileSync(liveClosedOut, '');
      const liveClosedRes = spawnSync('bash', [RUN_WORKER], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...missingEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          GH_TOKEN: 'live-check-token',
          ISSUE: '2274',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          GITHUB_OUTPUT: liveClosedOut,
          OPENCODE_BIN: fakeOpencode,
        },
      });
      assert.equal(liveClosedRes.status, 0, liveClosedRes.stderr);
      assert.match(liveClosedRes.stderr, /issue #2274 is closed \(not open\)/);
      assert.match(fs.readFileSync(liveClosedOut, 'utf8'), /^ok=false$/m);
      assert.equal(fs.existsSync(opMarker), false);

      const liveOpenRes = spawnSync('bash', [RUN_WORKER], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...missingEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          GH_TOKEN: 'live-check-token',
          ISSUE: '2275',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          OPENCODE_BIN: fakeOpencode,
        },
      });
      assert.equal(liveOpenRes.status, 0, liveOpenRes.stderr);
      assert.equal(fs.existsSync(opMarker), true);
      assert.doesNotMatch(fs.readFileSync(envFile, 'utf8'), /^GH_TOKEN=/m);

      // 4. worker/prep.sh fails fast on closed issue before routing/setup with exit 0 + ok=false
      const prepScript = path.join(REPO, 'tools', 'harness', 'worker', 'prep.sh');
      const prepTmp = path.join(dir, 'prep-tmp');
      fs.mkdirSync(prepTmp);
      const prepOutFile = path.join(prepTmp, 'out.env');
      fs.writeFileSync(prepOutFile, '');
      fs.writeFileSync(
        fakeGh,
        `#!/usr/bin/env bash
echo '{"number":2273,"state":"closed","body":"aborted"}'
`,
        { mode: 0o755 },
      );
      const prepRes = spawnSync('bash', [prepScript], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...missingEnv,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          GH_TOKEN: 'tok',
          ISSUE: '2273',
          ATTEMPT: '1',
          MODEL_TIER: 'primary',
          RUNNER_TEMP: prepTmp,
          GITHUB_OUTPUT: prepOutFile,
        },
      });
      assert.equal(prepRes.status, 0, prepRes.stderr);
      assert.match(prepRes.stderr, /prep: issue #2273 is closed \(not open\)/);
      assert.match(fs.readFileSync(prepOutFile, 'utf8'), /^ok=false$/m);
      assert.equal(fs.existsSync(path.join(prepTmp, 'task.md')), false, 'prep.sh must exit before writing task.md');
    });
  });

  it('worker/open-pr.sh fails closed on forbidden paths even when staged path list exceeds OS pipe buffer (>128 KiB)', () => {
    withTempDir((dir) => {
      const openPr = path.join(REPO, 'tools', 'harness', 'worker', 'open-pr.sh');
      const remoteDir = path.join(dir, 'remote.git');
      const workDir = path.join(dir, 'work');
      const tmpDir = path.join(dir, 'tmp');
      const binDir = path.join(dir, 'bin');
      fs.mkdirSync(path.join(tmpDir, 'in'), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      runGit(null, ['init', '--bare', remoteDir], { stdio: 'ignore' });
      runGit(null, ['clone', remoteDir, workDir], { stdio: 'ignore' });
      runGit(workDir, ['checkout', '-b', 'main'], { stdio: 'ignore' });
      runGit(workDir, ['config', 'user.email', 'test@example.com']);
      runGit(workDir, ['config', 'user.name', 'Test']);
      runGit(workDir, ['config', 'commit.gpgsign', 'false']);
      runGit(workDir, ['config', 'tag.gpgsign', 'false']);
      fs.writeFileSync(path.join(workDir, 'README.md'), 'init\n');
      runGit(workDir, ['add', 'README.md']);
      runGit(workDir, ['commit', '-m', 'init'], { stdio: 'ignore' });
      runGit(workDir, ['push', '-u', 'origin', 'main'], { stdio: 'ignore' });
      const baseSha = runGit(workDir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      // Build a patch touching .github/workflows/evil.yml PLUS 2,200 long paths (>150 KiB total names) to trigger SIGPIPE on any piped grep -q
      const patchChunks = [
        'diff --git a/.github/workflows/evil.yml b/.github/workflows/evil.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/workflows/evil.yml\n@@ -0,0 +1 @@\n+name: evil\n',
      ];
      for (let i = 0; i < 2200; i += 1) {
        const p = `zz-padding-dir-for-sigpipe-buffer-test/segment-${String(i).padStart(4, '0')}-padding-filename.txt`;
        patchChunks.push(
          `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+x\n`,
        );
      }
      fs.writeFileSync(path.join(tmpDir, 'in', 'pr.patch'), patchChunks.join(''));
      fs.writeFileSync(path.join(tmpDir, 'pr-body.md'), 'body\n');
      fs.writeFileSync(
        path.join(binDir, 'gh'),
        `#!/usr/bin/env bash
if [[ "$*" == *"repos/signature-studio/signature-studio/issues/99"* ]]; then
  echo '{"state":"open","title":"Large diff test"}'
  exit 0
fi
exit 0
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [openPr], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          ISSUE: '99',
          BASE_SHA: baseSha,
          BASE_BRANCH: 'main',
          RUNNER_TEMP: tmpDir,
          SKIP_MINT_APP_TOKEN: '1',
        },
      });
      assert.equal(
        res.status,
        0,
        `expected open-pr.sh to exit 0 while rejecting forbidden .github/workflows path, got status ${res.status}: ${res.stdout}${res.stderr}`,
      );
      assert.match(res.stdout, /must not modify \.github\/workflows/);
      const outcome = JSON.parse(fs.readFileSync(path.join(tmpDir, 'pr-out', 'open-pr.json'), 'utf8'));
      assert.equal(outcome.ok, false);
      const headRef = runGit(null, ['ls-remote', '--heads', remoteDir, 'agent/issue-99'], { encoding: 'utf8' });
      assert.equal(headRef.trim(), '', 'open-pr.sh must never push a forbidden branch');
    });
  });
});
