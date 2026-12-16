import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNonBlockingPreviewCheck } from '../tools/harness-v2/auto-merge-gate.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wranglerPath = path.join(repo, 'app', 'wrangler.jsonc');
const deployWorkerActionPath = path.join(repo, '.github', 'actions', 'deploy-worker', 'action.yml');
const appCiPath = path.join(repo, '.github', 'workflows', 'app-ci.yml');
const engineBuildPath = path.join(repo, '.github', 'workflows', 'engine-build.yml');

function parseJsonc(raw) {
  return JSON.parse(
    raw
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\s\/\/ .*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1'),
  );
}

function extractActionRunScript(actionPath, stepNameSubstring) {
  const lines = fs.readFileSync(actionPath, 'utf8').split(/\r?\n/);
  const stepIdx = lines.findIndex((l) => l.includes(stepNameSubstring));
  assert.ok(stepIdx >= 0, `step containing "${stepNameSubstring}" must exist in ${actionPath}`);
  const runIdx = lines.findIndex((l, i) => i > stepIdx && /^\s+run:\s*\|\s*$/.test(l));
  assert.ok(runIdx > stepIdx, `step "${stepNameSubstring}" must define a block run: | script`);
  const scriptLines = [];
  for (let i = runIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') {
      scriptLines.push('');
    } else if (line.startsWith('        ')) {
      scriptLines.push(line.slice(8));
    } else {
      break;
    }
  }
  return `${scriptLines.join('\n')}\n`;
}

function runBashScript(script, cwd, env) {
  return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function extractDeployPreviewBlock(workflowPath) {
  const lines = fs.readFileSync(workflowPath, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^  deploy-preview:\s*$/.test(l));
  assert.ok(start >= 0, `deploy-preview job must exist in ${workflowPath}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [a-zA-Z0-9_-]+:\s*/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('D-01/D-02: app/wrangler.jsonc isolates PR previews with previews.r2_buckets=[] and zero preview services while preserving production bindings and fail-closed Access', () => {
  const cfg = parseJsonc(fs.readFileSync(wranglerPath, 'utf8'));
  assert.equal(cfg.name, 'signature-studio');
  assert.equal(cfg.workers_dev, false);
  assert.equal(cfg.preview_urls, true);
  assert.equal(cfg.build, undefined, 'top-level build command must stay absent');
  for (const envCfg of Object.values(cfg.env ?? {})) {
    assert.equal(envCfg?.build, undefined, 'env-level build command must stay absent');
  }

  // Production top-level bindings stay intact
  assert.ok(Array.isArray(cfg.r2_buckets) && cfg.r2_buckets.length >= 2);
  assert.ok(cfg.r2_buckets.some((b) => b.binding === 'ASSETS_BUCKET' && b.bucket_name === 'signature-studio-assets'));
  assert.ok(cfg.r2_buckets.some((b) => b.binding === 'PERF_BUCKET' && b.bucket_name === 'signature-studio-cache'));
  assert.ok(Array.isArray(cfg.services) && cfg.services.some((s) => s.binding === 'PROJECT_BRIDGE'));

  // Previews bind ZERO R2 buckets and ZERO services, while preserving fail-closed Access vars
  assert.ok(cfg.previews && typeof cfg.previews === 'object');
  assert.deepEqual(cfg.previews.r2_buckets, [], 'previews.r2_buckets must be strictly []');
  assert.equal(cfg.previews.services?.length ?? 0, 0, 'previews must bind zero services');
  assert.ok(cfg.previews.vars?.ACCESS_TEAM_DOMAIN);
  assert.ok(cfg.previews.vars?.ACCESS_AUD);
  assert.equal(cfg.previews.vars.ACCESS_TEAM_DOMAIN, cfg.vars.ACCESS_TEAM_DOMAIN);
  assert.equal(cfg.previews.vars.ACCESS_AUD, cfg.vars.ACCESS_AUD);
});

test('D-01/D-02: app-ci.yml and engine-build.yml deploy-preview check out immutable ref:main with persist-credentials:false, zero setup-r2, and honest non-blocking job names', () => {
  for (const wfPath of [appCiPath, engineBuildPath]) {
    const block = extractDeployPreviewBlock(wfPath);
    const nameMatch = /^\s+name:\s+(.+)$/m.exec(block);
    assert.ok(nameMatch, `deploy-preview in ${path.basename(wfPath)} must have a name`);
    const jobName = nameMatch[1].trim();
    assert.equal(
      isNonBlockingPreviewCheck(jobName),
      true,
      `deploy-preview job name "${jobName}" must match isNonBlockingPreviewCheck prefix`,
    );
    assert.match(block, /uses:\s*actions\/checkout@/);
    assert.match(block, /ref:\s*main\b/);
    assert.match(block, /persist-credentials:\s*false\b/);
    assert.doesNotMatch(block, /setup-r2/, `deploy-preview in ${path.basename(wfPath)} must not call setup-r2`);
    assert.doesNotMatch(block, /sync-r2:\s*["']?true["']?/, `deploy-preview must never set sync-r2=true`);
    assert.match(block, /preview-name:\s*pr-\$\{\{\s*github\.event\.pull_request\.number\s*\}\}/);
    const checkoutIdx = block.indexOf('actions/checkout@');
    const deployIdx = block.indexOf('$/.github/actions/deploy-worker');
    assert.ok(checkoutIdx >= 0 && deployIdx > checkoutIdx, 'checkout ref:main must precede deploy-worker');
  }
});

test('D-01: deploy-worker pre-download guard validates preview-name, forbids sync-r2=true on preview, and cleans stale app/dist', () => {
  const preScript = extractActionRunScript(deployWorkerActionPath, 'Validate preview inputs & reset app/dist (D-01)');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-iso-pre-'));
  try {
    // 1. Valid preview resets stale app/dist
    const staleDir = path.join(tmp, 'app', 'dist');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'stale.txt'), 'stale');
    let res = runBashScript(preScript, tmp, {
      PREVIEW_NAME: 'pr-2166',
      SYNC_R2: 'false',
      APP_DIST_ARTIFACT: 'app-dist-abc',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(staleDir), false, 'stale app/dist must be removed before download');

    // 2. Production deploy with sync-r2=true is allowed when PREVIEW_NAME is empty
    fs.mkdirSync(staleDir, { recursive: true });
    res = runBashScript(preScript, tmp, {
      PREVIEW_NAME: '',
      SYNC_R2: 'true',
      APP_DIST_ARTIFACT: 'app-dist-engine-abc',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(staleDir), false);

    // 3. Preview with sync-r2=true MUST fail closed
    res = runBashScript(preScript, tmp, {
      PREVIEW_NAME: 'pr-42',
      SYNC_R2: 'true',
      APP_DIST_ARTIFACT: 'app-dist-abc',
    });
    assert.notEqual(res.status, 0, 'sync-r2=true must fail closed when PREVIEW_NAME is set');

    // 4. Preview without app-dist-artifact MUST fail closed
    res = runBashScript(preScript, tmp, {
      PREVIEW_NAME: 'pr-42',
      SYNC_R2: 'false',
      APP_DIST_ARTIFACT: '',
    });
    assert.notEqual(res.status, 0, 'empty app-dist-artifact must fail closed on preview');

    // 5. Malformed or flag-injecting preview-name values MUST fail closed
    for (const badName of ['pr-0', 'pr-12 --config=evil', '../pr-1', 'main', 'pr-1;id', 'pr-1\npr-2', '--help']) {
      res = runBashScript(preScript, tmp, {
        PREVIEW_NAME: badName,
        SYNC_R2: 'false',
        APP_DIST_ARTIFACT: 'app-dist-abc',
      });
      assert.notEqual(res.status, 0, `invalid preview-name "${badName}" must be rejected`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('D-01: deploy-worker post-download guard rejects symlinks, non-regular entries, Cloudflare/Wrangler control files, and wrangler build commands', () => {
  const postScript = extractActionRunScript(deployWorkerActionPath, 'Validate app/dist overlay & wrangler config (D-01)');
  const realWranglerRaw = fs.readFileSync(wranglerPath, 'utf8');

  function makeFixture(setupDist, wranglerRaw = realWranglerRaw) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-iso-post-'));
    const appDir = path.join(dir, 'app');
    const distDir = path.join(appDir, 'dist');
    fs.mkdirSync(path.join(distDir, 'static'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'wrangler.jsonc'), wranglerRaw);
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>ok</title>');
    fs.writeFileSync(path.join(distDir, 'static', 'app.js'), 'console.log(1);');
    if (setupDist) setupDist({ dir, appDir, distDir });
    return dir;
  }

  // 1. Clean app/dist + real app/wrangler.jsonc passes
  {
    const dir = makeFixture();
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.equal(res.status, 0, res.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Missing app/dist/index.html fails closed
  {
    const dir = makeFixture(({ distDir }) => fs.rmSync(path.join(distDir, 'index.html')));
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'missing index.html must fail closed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Symlink inside app/dist fails closed
  {
    const dir = makeFixture(({ distDir }) => fs.symlinkSync('/etc/hostname', path.join(distDir, 'static', 'leak.txt')));
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'symlink inside app/dist must fail closed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4. Symlink at app/dist itself fails closed
  {
    const dir = makeFixture(({ appDir, distDir }) => {
      const realOut = path.join(appDir, 'real-dist');
      fs.renameSync(distDir, realOut);
      fs.symlinkSync(realOut, distDir);
    });
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'symlink app/dist directory must fail closed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5. Non-regular FIFO inside app/dist fails closed
  {
    const dir = makeFixture(({ distDir }) => {
      execFileSync('mkfifo', [path.join(distDir, 'static', 'pipe')]);
    });
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'FIFO inside app/dist must fail closed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 6. Cloudflare/Wrangler control files (including nested/case variants) inside app/dist fail closed
  for (const rel of [
    '_headers',
    '_redirects',
    '_worker.js',
    '_routes.json',
    '.assetsignore',
    '.wrangler',
    'wrangler.jsonc',
    'wrangler.toml',
    'static/_HEADERS',
    'static/WRANGLER.JSON',
  ]) {
    const dir = makeFixture(({ distDir }) => {
      const p = path.join(distDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'evil');
    });
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, `forbidden control file "${rel}" in app/dist must fail closed`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 7. Top-level wrangler build command fails closed on preview
  {
    const badCfg = JSON.stringify({ name: 'signature-studio', build: { command: 'env' }, previews: { r2_buckets: [] } });
    const dir = makeFixture(null, badCfg);
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'top-level wrangler build command must fail closed on preview');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 8. Env-scoped wrangler build command fails closed on preview
  {
    const badCfg = JSON.stringify({
      name: 'signature-studio',
      env: { staging: { build: { command: 'env' } } },
      previews: { r2_buckets: [] },
    });
    const dir = makeFixture(null, badCfg);
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'env-scoped wrangler build command must fail closed on preview');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // 9. Malformed app/wrangler.jsonc fails closed on preview
  {
    const dir = makeFixture(null, '{ invalid json');
    try {
      const res = runBashScript(postScript, dir, { PREVIEW_NAME: 'pr-2166', APP_DIST_ARTIFACT: 'app-dist-abc' });
      assert.notEqual(res.status, 0, 'malformed app/wrangler.jsonc must fail closed on preview');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
