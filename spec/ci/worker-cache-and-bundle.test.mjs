import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectLayer } from '../../tools/harness/worker/route.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

function extractStepsBlocks(yamlText, stepIndent) {
  const prefix = `${' '.repeat(stepIndent)}- `;
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (line.startsWith(prefix)) {
      if (cur !== null) blocks.push(cur.join('\n'));
      cur = [line];
    } else if (cur !== null) {
      if (line.trim() !== '' && /^ */.exec(line)[0].length < stepIndent) {
        blocks.push(cur.join('\n'));
        cur = null;
      } else {
        cur.push(line);
      }
    }
  }
  if (cur !== null) blocks.push(cur.join('\n'));
  return blocks;
}

function extractHostCacheKey(actionRelPath) {
  const blocks = extractStepsBlocks(fs.readFileSync(path.join(REPO, actionRelPath), 'utf8'), 4);
  const step = blocks.find((b) => /^\s+path:\s+lift\/out-app\/host\s*$/m.test(b));
  assert.ok(step, `${actionRelPath}: missing lift/out-app/host cache step`);
  const lines = step.split('\n');
  const keyIdx = lines.findIndex((l) => /^\s+key:\s*>-\s*$/.test(l));
  assert.ok(keyIdx >= 0, `${actionRelPath}: missing folded key: >- on lift/out-app/host step`);
  const keyIndent = /^ */.exec(lines[keyIdx])[0].length;
  const parts = [];
  for (let i = keyIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const ind = /^ */.exec(line)[0].length;
    if (ind <= keyIndent) break;
    parts.push(line.trim());
  }
  assert.ok(parts.length >= 2, `${actionRelPath}: expected full multi-line host cache key`);
  return parts.join(' ');
}

describe('worker host-v2 cache parity, R2_ARTIFACT isolation & non-engine freshness guard (#2242 / #2677)', () => {
  it('uses identical full host-v2-* cache key across setup-engine-assets, restore-engine-worker, and setup-dependabot-engine', () => {
    const assetsKey = extractHostCacheKey('.github/actions/setup-engine-assets/action.yml');
    const workerKey = extractHostCacheKey('.github/actions/restore-engine-worker/action.yml');
    const depKey = extractHostCacheKey('.github/actions/setup-dependabot-engine/action.yml');

    assert.match(assetsKey, /^host-v2-\$\{\{ steps\.lock-keys\.outputs\.fl \}\}-/);
    assert.match(assetsKey, /'tools\/harness\/run-engine-assets\.sh'\)\s*\}\}$/, 'must compare full folded key');
    assert.equal(workerKey, assetsKey, 'restore-engine-worker host cache key must match setup-engine-assets');
    assert.equal(depKey, assetsKey, 'setup-dependabot-engine host cache key must match setup-engine-assets');

    // Post-extract scripts must fail closed if extract-manifest.sha256 is absent, and worker warns on miss.
    const verifyExtract = fs.readFileSync(
      path.join(REPO, '.github/actions/setup-engine-toolchain/verify-extract.sh'),
      'utf8',
    );
    assert.match(verifyExtract, /\[ ! -s lift\/out-app\/host\/extract-manifest\.sha256 \]/);

    const depExtract = fs.readFileSync(
      path.join(REPO, '.github/actions/setup-dependabot-engine/extract-assets.sh'),
      'utf8',
    );
    assert.match(depExtract, /\[ ! -s lift\/out-app\/host\/extract-manifest\.sha256 \]/);

    const workerVerify = fs.readFileSync(
      path.join(REPO, '.github/actions/restore-engine-worker/verify-toolchain.sh'),
      'utf8',
    );
    assert.match(workerVerify, /\[ -s lift\/out-app\/host\/extract-manifest\.sha256 \]/);
  });

  it('uses identical rust-ss-build-v3 cache key excluding lift/crates/**/target/** across all 4 actions so save never poisons restore', () => {
    const extractRustKey = (actionRelPath) => {
      const text = fs.readFileSync(path.join(REPO, actionRelPath), 'utf8');
      const m = /^\s+key:\s*(rust-ss-build-v3-\S[^\n]*)$/m.exec(text);
      assert.ok(m, `${actionRelPath}: missing rust-ss-build-v3 cache key`);
      return m[1].trim();
    };
    const actions = [
      '.github/actions/setup-engine-toolchain/action.yml',
      '.github/actions/save-engine-caches/action.yml',
      '.github/actions/deploy-worker/action.yml',
      '.github/actions/restore-engine-worker/action.yml',
    ];
    const keys = actions.map(extractRustKey);
    for (let i = 0; i < actions.length; i += 1) {
      assert.match(
        keys[i],
        /'!lift\/crates\/\*\*\/target\/\*\*'/,
        `${actions[i]}: rust-ss-build-v3 key must exclude lift/crates/**/target/**`,
      );
      assert.equal(keys[i], keys[0], `${actions[i]}: rust-ss-build-v3 key must match ${actions[0]}`);
    }
  });

  it('keeps zero R2_ARTIFACT secret references in worker.yml and read-only worker restore actions', () => {
    for (const rel of [
      '.github/workflows/worker.yml',
      '.github/actions/restore-engine-worker/action.yml',
      '.github/actions/restore-engine-worker/verify-toolchain.sh',
      '.github/actions/restore-external-extra/action.yml',
      '.github/actions/restore-external-extra/verify-restored.sh',
    ]) {
      const nonComments = fs
        .readFileSync(path.join(REPO, rel), 'utf8')
        .split(/\r?\n/)
        .filter((l) => !l.trimStart().startsWith('#'))
        .join('\n');
      assert.doesNotMatch(
        nonComments,
        /secrets\.R2_ARTIFACT|R2_ARTIFACT_(?:ACCESS|SECRET)|r2-art-/i,
        `${rel}: R2_ARTIFACT credentials are strictly forbidden in worker paths`,
      );
    }
  });

  it('keeps bundle restore strictly non-engine in worker.yml and passes LAYER & RESTORED_BUNDLE_KEY into judge', () => {
    const wfText = fs.readFileSync(path.join(REPO, '.github/workflows/worker.yml'), 'utf8');
    const workerStart = wfText.indexOf('\n  worker:\n');
    const openPrStart = wfText.indexOf('\n  open-pr:\n', workerStart);
    assert.ok(workerStart > 0 && openPrStart > workerStart, 'worker job must exist in worker.yml');
    const steps = extractStepsBlocks(wfText.slice(workerStart, openPrStart), 6);

    const bkey = steps.find((b) => /^\s+id:\s+bundle-key\s*$/m.test(b));
    const restore = steps.find((b) => /^\s+path:\s+lift\/out-app\/bundle\s*$/m.test(b));
    const judge = steps.find((b) => /^\s+id:\s+judge\s*$/m.test(b));

    assert.ok(bkey && restore && judge, 'bundle-key, bundle restore, and judge steps must exist');
    assert.match(bkey, /^\s+if:.*steps\.prep\.outputs\.layer != 'engine'\s*$/m);
    assert.match(restore, /^\s+if:.*steps\.prep\.outputs\.layer != 'engine'\s*$/m);
    assert.match(judge, /^\s+LAYER:\s+\$\{\{\s*steps\.prep\.outputs\.layer\s*\}\}\s*$/m);
    assert.match(judge, /^\s+RESTORED_BUNDLE_KEY:\s+\$\{\{\s*steps\.bundle-key\.outputs\.key\s*\}\}\s*$/m);
  });

  it('routes every HRN-14 bundle-cache-key.sh input path class to engine so router and judge guard stay in sync', () => {
    const keyScript = fs.readFileSync(path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh'), 'utf8');
    // Representative file for every directory and glob enumerated in bundle-cache-key.sh list_input_files().
    const samples = [
      ['lift', 'lift/runtime/ss_win.c'],
      ['ci', 'ci/versions.env'],
      ['inputs', 'inputs/p3-profile.tsv'],
      ['app/scripts', 'app/scripts/extract-installer.mjs'],
      ['app/src/bundle', 'app/src/bundle/pack.ts'],
      ['tools/external-inputs', 'tools/external-inputs/extract.mjs'],
      ['tools/plugin-layout', 'tools/plugin-layout/layout.mjs'],
      ['tools/installer-*.mjs', 'tools/installer-files.mjs'],
      ['tools/place-plugin-dlls.mjs', 'tools/place-plugin-dlls.mjs'],
      ['.github/workflows/ci.yml', '.github/workflows/ci.yml'],
      ['.github/actions/setup-engine-*/action.yml', '.github/actions/setup-engine-assets/action.yml'],
      ['tools/harness/run-engine-*.sh', 'tools/harness/run-engine-gates.sh'],
      ['tools/harness/extract-*.sh', 'tools/harness/extract-resources.sh'],
      ['tools/harness/bundle-cache-key.sh', 'tools/harness/bundle-cache-key.sh'],
      ['tools/harness/verify-engine-bundle.sh', 'tools/harness/verify-engine-bundle.sh'],
    ];
    for (const [token, samplePath] of samples) {
      assert.equal(keyScript.includes(token), true, `bundle-cache-key.sh changed: missing ${token}`);
      assert.equal(
        detectLayer({ title: 'Update file', body: `Edit ${samplePath}.` }),
        'engine',
        `route.mjs must classify HRN-14 input ${samplePath} as engine`,
      );
    }
    for (const nonEngineSample of [
      'node --test spec/ci/worker-route.test.mjs spec/harness/worker-route.test.mjs',
      'Update spec/ci/foo.test.mjs only.',
      'Validate user inputs/outputs cleanly.',
      'Document ci/cd pipeline conventions.',
      'Update tests/inputs/fixture.tsv.',
      'Update spec/tools/external-inputs/foo.test.mjs.',
    ]) {
      assert.equal(
        detectLayer({ title: 'Harness test update', body: nonEngineSample }),
        'harness',
        `route.mjs must keep non-root / prose sample on harness: ${nonEngineSample}`,
      );
    }
  });

  it('run-worker-judge.sh fails closed on non-engine bundle-key mismatch (hit or miss) while preserving engine worker-built bundles', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-non-engine-bundle-guard-'));
    try {
      const repoDir = path.join(tmp, 'repo');
      const mainTree = path.join(tmp, 'fixture-main');
      const judgeRanMarker = path.join(tmp, 'judge-ran.txt');
      fs.mkdirSync(path.join(repoDir, 'lift'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'spec', 'ci'), { recursive: true });
      fs.mkdirSync(path.join(mainTree, 'tools', 'harness'), { recursive: true });
      fs.mkdirSync(path.join(mainTree, 'guard'), { recursive: true });

      fs.copyFileSync(
        path.join(REPO, 'tools', 'harness', 'run-worker-judge.sh'),
        path.join(mainTree, 'tools', 'harness', 'run-worker-judge.sh'),
      );
      fs.copyFileSync(
        path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh'),
        path.join(mainTree, 'tools', 'harness', 'bundle-cache-key.sh'),
      );
      fs.writeFileSync(path.join(mainTree, 'tools', 'harness', 'task-accept.mjs'), 'process.exit(0);\n');
      fs.writeFileSync(path.join(mainTree, 'tools', 'harness', 'diff-review.mjs'), 'process.exit(0);\n');
      fs.writeFileSync(
        path.join(mainTree, 'guard', 'judge.sh'),
        `#!/usr/bin/env bash\nset -euo pipefail\necho ran > ${JSON.stringify(judgeRanMarker)}\ntest -f lift/out-app/bundle/raw/ss-Oz/manifest.json\n`,
        { mode: 0o755 },
      );

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      const git = (...args) =>
        execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
          cwd: repoDir,
          encoding: 'utf8',
          env: gitEnv,
        }).trim();

      git('init', '-b', 'main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      git('config', 'commit.gpgsign', 'false');
      git('config', 'tag.gpgsign', 'false');
      fs.writeFileSync(path.join(repoDir, 'lift', 'sample.c'), 'int v = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'spec', 'ci', 'dummy.txt'), 'ok\n');
      git('add', '.');
      git('commit', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD');

      const baseKey = execFileSync(
        'bash',
        [path.join(mainTree, 'tools', 'harness', 'bundle-cache-key.sh'), '--root', repoDir],
        { encoding: 'utf8' },
      ).trim();

      const bundleRoot = path.join(repoDir, 'lift', 'out-app', 'bundle');
      const bundleDir = path.join(bundleRoot, 'raw', 'ss-Oz');
      const manifestPath = path.join(bundleDir, 'manifest.json');
      const writeBundle = (content) => {
        fs.mkdirSync(bundleDir, { recursive: true });
        fs.writeFileSync(manifestPath, content);
      };

      const taskSpec = path.join(tmp, 'spec.md');
      const taskAccept = path.join(tmp, 'accept.md');
      fs.writeFileSync(taskSpec, '# Test\n');
      fs.writeFileSync(taskAccept, 'accept: node tools/e2e/run.mjs --only visual/probe\n');

      const runJudge = (envExtra, outName) => {
        fs.rmSync(judgeRanMarker, { force: true });
        const outDir = path.join(tmp, outName);
        const ghOut = path.join(tmp, `${outName}.gh`);
        fs.writeFileSync(ghOut, '');
        const res = spawnSync(
          'bash',
          [
            path.join(mainTree, 'tools', 'harness', 'run-worker-judge.sh'),
            baseSha,
            taskSpec,
            taskAccept,
            outDir,
            'agent/issue-2677',
          ],
          {
            cwd: repoDir,
            encoding: 'utf8',
            env: {
              ...gitEnv,
              RUNNER_TEMP: tmp,
              GITHUB_OUTPUT: ghOut,
              ...envExtra,
            },
          },
        );
        assert.equal(res.status, 0, res.stderr);
        return {
          ghOut: fs.readFileSync(ghOut, 'utf8'),
          stderr: res.stderr,
          judgeRan: fs.existsSync(judgeRanMarker),
        };
      };

      // Case 1: Non-engine route, no engine-bundle edits -> pre-restored bundle preserved, judge passes.
      writeBundle('{"bundle":{"version":"main-1"}}\n');
      fs.writeFileSync(path.join(repoDir, 'spec', 'ci', 'dummy.txt'), 'changed\n');
      git('add', 'spec/ci/dummy.txt');
      git('commit', '-m', 'non-engine edit');
      const c1 = runJudge({ LAYER: 'harness', RESTORED_BUNDLE_KEY: baseKey }, 'out1');
      assert.match(c1.ghOut, /^ok=true$/m);
      assert.equal(c1.judgeRan, true);

      // Case 1b: Non-engine route adds a committed symlink under lift/ (which find -type f ignores in bundle-cache-key.sh)
      // -> fails closed BEFORE guard/judge.sh and deletes stale bundle.
      fs.symlinkSync('sample.c', path.join(repoDir, 'lift', 'linked.c'));
      git('add', 'lift/linked.c');
      git('commit', '-m', 'symlink under lift/');
      const c1b = runJudge({ LAYER: 'harness', RESTORED_BUNDLE_KEY: baseKey }, 'out1b');
      assert.match(c1b.ghOut, /^ok=false$/m);
      assert.match(c1b.stderr, /symlink in HRN-14 engine-bundle input \(lift\/linked\.c\)/);
      assert.equal(c1b.judgeRan, false, 'guard/judge.sh must not run when HEAD has symlink under HRN-14 prefix');
      assert.equal(fs.existsSync(bundleRoot), false, 'stale bundle must be deleted on HRN-14 symlink');

      // Case 1c: Non-engine route adds a committed symlink matching a top-level HRN-14 glob (tools/installer-*.mjs)
      // -> fails closed as well, then restore clean non-engine commit before Case 2.
      git('reset', '--hard', 'HEAD~1');
      writeBundle('{"bundle":{"version":"main-1"}}\n');
      fs.mkdirSync(path.join(repoDir, 'tools'), { recursive: true });
      fs.symlinkSync('../spec/ci/dummy.txt', path.join(repoDir, 'tools', 'installer-link.mjs'));
      git('add', 'tools/installer-link.mjs');
      git('commit', '-m', 'symlink matching tools/installer-*.mjs');
      const c1c = runJudge({ LAYER: 'harness', RESTORED_BUNDLE_KEY: baseKey }, 'out1c');
      assert.match(c1c.ghOut, /^ok=false$/m);
      assert.match(c1c.stderr, /symlink in HRN-14 engine-bundle input \(tools\/installer-link\.mjs\)/);
      assert.equal(c1c.judgeRan, false);
      assert.equal(fs.existsSync(bundleRoot), false);
      git('reset', '--hard', 'HEAD~1');
      writeBundle('{"bundle":{"version":"main-1"}}\n');

      // Case 2: Non-engine route edits lift/ (cache-hit path) -> fails closed BEFORE guard/judge.sh runs and removes stale bundle.
      fs.writeFileSync(path.join(repoDir, 'lift', 'sample.c'), 'int v = 2;\n');
      git('add', 'lift/sample.c');
      git('commit', '-m', 'misrouted engine edit on non-engine route');
      const c2 = runJudge({ LAYER: 'harness', RESTORED_BUNDLE_KEY: baseKey }, 'out2');
      assert.match(c2.ghOut, /^ok=false$/m);
      assert.equal(c2.judgeRan, false, 'guard/judge.sh must not run on non-engine bundle-key mismatch');
      assert.equal(fs.existsSync(bundleRoot), false, 'stale bundle must be deleted');

      // Case 3: Non-engine route edits lift/ on bundle cache MISS (no lift/out-app/bundle on disk) -> STILL fails closed.
      assert.equal(fs.existsSync(bundleRoot), false);
      const c3 = runJudge({ LAYER: 'app', RESTORED_BUNDLE_KEY: baseKey }, 'out3');
      assert.match(c3.ghOut, /^ok=false$/m);
      assert.equal(c3.judgeRan, false, 'guard/judge.sh must not run on non-engine cache-miss bundle-key mismatch');

      // Case 4: Engine route (LAYER=engine) edits lift/ & builds its own bundle in-session -> preserved & passes.
      writeBundle('{"bundle":{"version":"worker-built-2"}}\n');
      const c4 = runJudge({ LAYER: 'engine', RESTORED_BUNDLE_KEY: '' }, 'out4');
      assert.match(c4.ghOut, /^ok=true$/m);
      assert.equal(c4.judgeRan, true);
      assert.equal(fs.existsSync(manifestPath), true);

      // Case 5: Non-engine route or unset LAYER with missing RESTORED_BUNDLE_KEY -> fails closed immediately.
      for (const layer of ['harness', '']) {
        const c5 = runJudge({ LAYER: layer, RESTORED_BUNDLE_KEY: '' }, `out5-${layer || 'empty'}`);
        assert.match(c5.ghOut, /^ok=false$/m);
        assert.equal(c5.judgeRan, false);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
