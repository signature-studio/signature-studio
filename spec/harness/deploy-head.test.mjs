import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { findStackedChildPrs } from '../../tools/harness/restack-open-prs.mjs';
import {
  buildHandoffMarkdown,
  buildWorkerOpenCodeConfig,
  extractJudgeDiagnostics,
  extractReviewFeedback,
  formatFailingCheckRuns,
  selectFailingActionJobIds,
} from '../../tools/harness/worker-handoff.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const VERIFY_DEPLOY_HEAD = path.join(REPO, 'tools', 'harness', 'verify-deploy-head.sh');
const BUNDLE_CACHE_KEY = path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh');
const POST_DEPLOY_CHECK = path.join(REPO, 'tools', 'harness', 'post-deploy-check.sh');
const SETUP_TRUSTED_REF = path.join(REPO, 'tools', 'harness', 'setup-trusted-ref.sh');
const REPORT_WORKER_ATTEMPT = path.join(REPO, 'tools', 'harness', 'report-worker-attempt.sh');
const RUN_WORKER = path.join(REPO, 'tools', 'harness', 'run-worker.sh');

const SHA_TARGET = '1'.repeat(40);
const SHA_AHEAD = '2'.repeat(40);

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
    const child = spawn('bash', args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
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
          ...process.env,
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
          ...process.env,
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
        'repos/org/repo/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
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
              { name: 'Tier-0 Fast Gate', status: 'completed', conclusion: 'success' },
              { name: 'Deploy Production', status: 'in_progress', conclusion: null },
            ],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'ci.yml',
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
        'repos/org/repo/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100&page=1': {
          body: {
            workflow_runs: [{ id: 6001, head_sha: SHA_AHEAD, status: 'completed', created_at: '2026-12-17T00:05:00Z' }],
          },
        },
        'repos/org/repo/actions/runs/6001/jobs?per_page=100': {
          body: {
            total_count: 1,
            jobs: [{ name: 'Deploy Production (Cloudflare)', status: 'completed', conclusion: 'success' }],
          },
        },
      });
      const res = spawnSync('bash', [VERIFY_DEPLOY_HEAD], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_WORKFLOWS: 'ci.yml',
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing rollback production deploy/);
    });
  });

  it('fails closed on diverged history or API errors', () => {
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
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'org/repo',
          GITHUB_SHA: SHA_TARGET,
          VERIFY_DEPLOY_RETRY_DELAYS: '0 0 0',
        },
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /refusing stale production deploy/);
    });
  });
});

describe('bundle-cache-key.sh (HRN-14 single-source cache key)', () => {
  it('produces deterministic keys that track engine inputs and ignore docs or lift/target', () => {
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, 'lift', 'crates', 'ss-interp'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'lift', 'target', 'release'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'lift', 'crates', 'ss-interp', 'lib.rs'), 'pub fn x() -> u32 { 1 }\n');
      fs.writeFileSync(path.join(dir, 'docs', 'readme.md'), 'hello v1\n');
      fs.writeFileSync(path.join(dir, 'lift', 'target', 'release', 'junk.o'), 'obj1');

      const outFile = path.join(dir, 'gh-output.txt');
      const runKey = (extraArgs = []) =>
        execFileSync('bash', [BUNDLE_CACHE_KEY, '--root', dir, ...extraArgs], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_OUTPUT: outFile },
        }).trim();

      const k1 = runKey();
      assert.match(k1, /^engine-bundle-[0-9a-f]{64}$/);
      assert.equal(runKey(), k1);

      // Out-of-scope edits must NOT change cache key
      fs.writeFileSync(path.join(dir, 'docs', 'readme.md'), 'hello v2\n');
      fs.writeFileSync(path.join(dir, 'lift', 'target', 'release', 'junk.o'), 'obj2');
      assert.equal(runKey(), k1);

      // --pr prefix & --github-output work
      const prKey = runKey(['--pr', '--github-output', 'bundle_key']);
      assert.equal(prKey, k1.replace('engine-bundle-', 'engine-bundle-pr-'));
      assert.match(fs.readFileSync(outFile, 'utf8'), new RegExp(`bundle_key=${prKey}`));

      // In-scope edit MUST change cache key
      fs.writeFileSync(path.join(dir, 'lift', 'crates', 'ss-interp', 'lib.rs'), 'pub fn x() -> u32 { 2 }\n');
      const k2 = runKey();
      assert.notEqual(k2, k1);
    });
  });
});

describe('post-deploy-check.sh (LIVE-01 post-deploy verification)', () => {
  it('fails closed when PROD_URL or Access credentials are absent, and skips only with --allow-skip-unconfigured', () => {
    const noUrlFail = spawnSync('bash', [POST_DEPLOY_CHECK], {
      encoding: 'utf8',
      env: { ...process.env, PROD_URL: '', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noUrlFail.status, 1);
    assert.match(noUrlFail.stderr, /PROD_URL is required/);

    const noCredsFail = spawnSync('bash', [POST_DEPLOY_CHECK, '--url', 'http://127.0.0.1:9'], {
      encoding: 'utf8',
      env: { ...process.env, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noCredsFail.status, 1);
    assert.match(noCredsFail.stderr, /CF_ACCESS_CLIENT_ID/);

    const noUrlSkip = spawnSync('bash', [POST_DEPLOY_CHECK, '--allow-skip-unconfigured'], {
      encoding: 'utf8',
      env: { ...process.env, PROD_URL: '', CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
    });
    assert.equal(noUrlSkip.status, 0);
    assert.match(noUrlSkip.stderr, /PROD_URL is unset/);

    const noCredsSkip = spawnSync(
      'bash',
      [POST_DEPLOY_CHECK, '--url', 'http://127.0.0.1:9', '--allow-skip-unconfigured'],
      {
        encoding: 'utf8',
        env: { ...process.env, CF_ACCESS_CLIENT_ID: '', CF_ACCESS_CLIENT_SECRET: '' },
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
          ...process.env,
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
        { env: { ...process.env, POST_DEPLOY_RETRY_DELAYS: '0 0' } },
      );
      assert.equal(badVer.status, 1);

      // Missing COEP header fails
      mode = 'missing-coep';
      const missingHdr = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...process.env, POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(missingHdr.status, 1);
      assert.match(missingHdr.stderr, /cross-origin-embedder-policy/i);

      // Malformed manifest fails
      mode = 'bad-manifest';
      const badManifest = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...process.env, POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(badManifest.status, 1);
      assert.match(badManifest.stderr, /failed integrity check/);

      // HTTP 500 fails
      mode = 'status500';
      const err500 = await runBashAsync([POST_DEPLOY_CHECK, '--url', baseUrl, '--no-access-auth'], {
        env: { ...process.env, POST_DEPLOY_RETRY_DELAYS: '0 0' },
      });
      assert.equal(err500.status, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('setup-trusted-ref.sh, report-worker-attempt.sh, and run-worker.sh', () => {
  it('setup-trusted-ref.sh creates and cleans up a detached worktree cleanly', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const wtDir = path.join(dir, 'trusted-wt');
      const ghOut = path.join(dir, 'gh.out');
      fs.mkdirSync(repoDir);
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# trusted agents\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

      const create = spawnSync('bash', [SETUP_TRUSTED_REF, 'create', wtDir, '--ref', 'HEAD', '--github-output'], {
        cwd: repoDir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: ghOut },
      });
      assert.equal(create.status, 0, create.stderr);
      assert.equal(create.stdout.trim(), headSha);
      assert.equal(fs.readFileSync(path.join(wtDir, 'AGENTS.md'), 'utf8'), '# trusted agents\n');
      assert.match(fs.readFileSync(ghOut, 'utf8'), new RegExp(`trusted_sha=${headSha}`));

      const clean = spawnSync('bash', [SETUP_TRUSTED_REF, 'cleanup', wtDir], { cwd: repoDir, encoding: 'utf8' });
      assert.equal(clean.status, 0, clean.stderr);
      assert.equal(fs.existsSync(wtDir), false);
    });
  });

  it('report-worker-attempt.sh emits exact BridgeStateDO contract JSON and optional HMAC callback', async () => {
    await withTempDirAsync(async (dir) => {
      const artDir = path.join(dir, 'artifacts');
      fs.mkdirSync(artDir, { recursive: true });
      fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify({ issue: 77, stage: 'export', exportOk: true }));
      fs.writeFileSync(path.join(artDir, 'open-pr.json'), JSON.stringify({ issue: 77, ok: true, pr: 2345 }));
      fs.writeFileSync(path.join(artDir, 'diff-review.json'), JSON.stringify({ issue: 77, ok: true }));

      let receivedBody = '';
      let receivedSig = '';
      const secret = 'test-hmac-secret';
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          receivedBody = Buffer.concat(chunks).toString('utf8');
          receivedSig = String(req.headers['x-bridge-signature-256'] ?? '');
          res.writeHead(200);
          res.end('ok');
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const okRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
          env: {
            ...process.env,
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
            SKIP_GH_POST: '1',
            BRIDGE_REPORT_URL: `http://127.0.0.1:${port}/internal/report`,
            BRIDGE_INTERNAL_SECRET: secret,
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
        const expectedSig = `sha256=${crypto.createHmac('sha256', secret).update(receivedBody).digest('hex')}`;
        assert.equal(receivedSig, expectedSig);

        // Failure case emits worker.failed + stage + deterministic signature
        fs.writeFileSync(
          path.join(artDir, 'meta.json'),
          JSON.stringify({ issue: 77, stage: 'judge', exportOk: false }),
        );
        fs.writeFileSync(path.join(artDir, 'judge.txt'), 'Error: test failed in app/src/a.ts:12\n');
        const failRes = await runBashAsync([REPORT_WORKER_ATTEMPT], {
          env: {
            ...process.env,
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
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('run-worker.sh reads AGENTS.md strictly from immutable MAIN_SHA and scrubs GITHUB_*/ACTIONS_* env vars', () => {
    withTempDir((dir) => {
      const repoDir = path.join(dir, 'repo');
      const tmpDir = path.join(dir, 'tmp');
      fs.mkdirSync(repoDir);
      fs.mkdirSync(tmpDir);
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'IMMUTABLE_MAIN_AGENTS_SENTINEL\n');
      execFileSync('git', ['add', 'AGENTS.md'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'main init'], { cwd: repoDir, stdio: 'ignore' });
      const mainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

      // Tamper with working-tree AGENTS.md on worker branch
      fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'TAMPERED_WORKER_AGENTS_IGNORE_RULES\n');
      fs.writeFileSync(path.join(tmpDir, 'task.md'), 'Fix bug in app/src/a.ts\n');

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
git commit -m "worker commit" >/dev/null
echo "worker report ok"
`,
        { mode: 0o755 },
      );

      const res = spawnSync('bash', [RUN_WORKER], {
        cwd: repoDir,
        encoding: 'utf8',
        env: {
          ...process.env,
          ISSUE: '55',
          MAIN_SHA: mainSha,
          RUNNER_TEMP: tmpDir,
          OPENCODE_BIN: fakeOpencode,
          GITHUB_TOKEN: 'should-be-scrubbed',
          ACTIONS_RUNTIME_TOKEN: 'should-be-scrubbed-oidc',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const promptSeen = fs.readFileSync(captureFile, 'utf8');
      assert.match(promptSeen, /IMMUTABLE_MAIN_AGENTS_SENTINEL/);
      assert.doesNotMatch(promptSeen, /TAMPERED_WORKER_AGENTS_IGNORE_RULES/);
      const envSeen = fs.readFileSync(envFile, 'utf8');
      assert.doesNotMatch(envSeen, /^GITHUB_TOKEN=/m);
      assert.doesNotMatch(envSeen, /^ACTIONS_RUNTIME_TOKEN=/m);
    });
  });

  it('worker-handoff.mjs enforces full Tier-2 policies, fail-closed slow tier, and full output redactions', () => {
    const cfg = buildWorkerOpenCodeConfig('primary', { primary: 'provider/primary-model' });
    assert.equal(cfg.model, 'provider/primary-model');
    assert.ok(cfg.policies.length >= 30, `expected full Tier-2 deny policy set (got ${cfg.policies.length})`);
    assert.ok(cfg.policies.some((p) => p.resource === 'shell:bws*' && p.effect === 'deny'));
    assert.ok(cfg.policies.some((p) => p.resource === 'shell:git push*main*' && p.effect === 'deny'));
    assert.ok(cfg.agents.worker.permissions.some((p) => p.action === 'question' && p.effect === 'deny'));

    // Fail-closed on slow tier missing OPENCODE_MODEL_SLOW or invalid tier (L-113)
    assert.throws(() => buildWorkerOpenCodeConfig('slow', { primary: 'provider/p', slow: '' }), /OPENCODE_MODEL_SLOW/);
    assert.throws(() => buildWorkerOpenCodeConfig('turbo', { primary: 'provider/p' }), /invalid worker model tier/);

    // Output redaction: </details, AWS AKIA, JWT, and 32-hex edge URLs
    const fakeHex = '0123456789abcdef'.repeat(2);
    const fakeAws = `AKIA${'1234567890ABCDEF'}`;
    const fakeJwt = `eyJ${'a'.repeat(12)}.eyJ${'b'.repeat(12)}.${'c'.repeat(12)}`;
    const diag = extractJudgeDiagnostics(`boom </details> ${fakeAws} ${fakeJwt} https://${fakeHex}.example.com/x\n`);
    assert.doesNotMatch(diag, /<\/details>/i);
    assert.doesNotMatch(diag, /AKIA/);
    assert.doesNotMatch(diag, /eyJ/);
    assert.doesNotMatch(diag, new RegExp(fakeHex));
    assert.match(diag, /\[REDACTED_TOKEN\]/);
    assert.match(diag, /\[REDACTED_URL\]/);

    // formatFailingCheckRuns excludes Auto-Merge Gate & Preview, validates details_url
    const runsOut = formatFailingCheckRuns(
      [
        { id: 1, name: 'Auto-Merge Gate (app-ci)', status: 'completed', conclusion: 'failure' },
        { id: 2, name: 'Deploy PR Worker Preview', status: 'completed', conclusion: 'failure' },
        {
          id: 3,
          name: 'Tier-0 Fast Gate',
          status: 'completed',
          conclusion: 'failure',
          details_url: 'https://evil.example/x',
          output: { title: `Failed </details> ${fakeAws}` },
        },
      ],
      { prNum: 12, headSha: SHA_TARGET },
    );
    assert.doesNotMatch(runsOut, /Auto-Merge Gate/);
    assert.doesNotMatch(runsOut, /Deploy PR Worker Preview/);
    assert.doesNotMatch(runsOut, /evil\.example/);
    assert.doesNotMatch(runsOut, /AKIA/);
    assert.match(runsOut, /Tier-0 Fast Gate/);

    // Job log excerpts + selectFailingActionJobIds + tiered judge diagnostics + trusted-human feedback + Mandatory Rules
    const jobRuns = [
      {
        id: 10,
        name: 'Tier-0 Fast Gate',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/signature-studio/signature-studio/actions/runs/99/job/123456',
      },
    ];
    assert.deepEqual(selectFailingActionJobIds(jobRuns), [{ id: '123456', name: 'Tier-0 Fast Gate' }]);
    const withLogs = formatFailingCheckRuns(jobRuns, {
      prNum: 12,
      headSha: SHA_TARGET,
      jobLogs: new Map([
        ['123456', '2026-12-17T00:00:00Z ok\n2026-12-17T00:00:01Z AssertionError: expected 1 === 2\n'],
      ]),
    });
    assert.match(withLogs, /Log excerpt:/);
    assert.match(withLogs, /AssertionError: expected 1 === 2/);

    // Tiered judge diagnostics retains early high-signal error despite >40 trailing info lines and drops benign noise
    const longJudge = [
      'window table: 12 entries',
      'judge: AssertionError on line 42',
      ...Array.from({ length: 45 }, (_, i) => `info progress line ${i}`),
    ].join('\n');
    const tiered = extractJudgeDiagnostics(longJudge, { maxLines: 10, maxChars: 2000 });
    assert.match(tiered, /judge: AssertionError on line 42/);
    assert.doesNotMatch(tiered, /window table:/);

    // Trusted human feedback + Mandatory Rules in handoff markdown
    const feedback = extractReviewFeedback(
      [
        {
          user: { login: 'pycabbage', type: 'User' },
          author_association: 'OWNER',
          body: 'Please fix the ring buffer wrap.',
        },
      ],
      [],
    );
    assert.equal(feedback.length, 1);
    const handoff = buildHandoffMarkdown({
      issueNumber: 42,
      attempt: 2,
      tier: 'primary',
      comments: [
        {
          user: { login: 'pycabbage', type: 'User' },
          author_association: 'OWNER',
          body: 'Please fix the ring buffer wrap.',
        },
      ],
    });
    assert.match(handoff, /## Mandatory Rules for This Attempt/);
    assert.match(handoff, /Please fix the ring buffer wrap\./);
  });

  it('restack-open-prs.mjs fails closed and retargets zero PRs when mergedBranches is empty', () => {
    const openPrs = [
      {
        number: 500,
        draft: false,
        user: { login: WORKER_BOT_LOGIN },
        head: { ref: 'agent/issue-20', sha: SHA_TARGET },
        base: { ref: 'agent/issue-19' },
      },
    ];
    assert.deepEqual(findStackedChildPrs(openPrs, new Set()), []);
    assert.equal(findStackedChildPrs(openPrs, new Set(['agent/issue-19'])).length, 1);
  });
});
