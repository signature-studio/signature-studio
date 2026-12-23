import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCAN_SH = path.join(REPO, 'guard', 'scan.sh');
const FLAGS_SH = path.join(REPO, 'guard', 'flags.sh');
const DEPLOY_LINT_SH = path.join(REPO, 'guard', 'deploy-lint.sh');

function withTempRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ci-guard-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeAndCommit(dir, relPath, content, msg) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  execFileSync('git', ['add', relPath], { cwd: dir });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'ignore' });
}

describe('guard/scan.sh behavioral security checks', () => {
  it('detects vendor names, 32-hex IDs, CF hostnames, python in tools/, mask, wranglergen, htmlclean, zerocopy, and flname', () => {
    withTempRepo((dir) => {
      const vendorWord = 'Anthr' + 'opic';
      const hexId = '0123456789abcdef'.repeat(2);
      const cfHost = `demo.${'workers'}.dev`;
      const pyBin = `py${'thon'}3`;
      const legacyId = `${'Fruity'}Engine`;
      const wrCfg = `${'wrangler'}.jsonc`;

      const cases = [
        { file: 'app/src/a.ts', body: `const x = "${vendorWord}";\n`, rule: 'vendor' },
        { file: 'app/src/b.ts', body: `const id = "${hexId}";\n`, rule: 'cfhex' },
        { file: 'app/src/c.ts', body: `const host = "https://${cfHost}";\n`, rule: 'cfhost' },
        { file: 'tools/tmp-tool.sh', body: `#!/usr/bin/env bash\n${pyBin} -V\n`, rule: 'python' },
        { file: '.github/workflows/tmp.yml', body: `run: echo "::add-mask::$SECRET"\n`, rule: 'mask' },
        { file: 'tools/gen.sh', body: `echo "{}" > ${wrCfg}\n`, rule: 'wranglergen' },
        { file: 'app/index.html', body: `<div><!-- comment --></div>\n`, rule: 'htmlclean' },
        { file: 'app/src/render.ts', body: `ctx.drawImage(src, 0, 0);\n`, rule: 'zerocopy' },
        { file: 'app/src/old.ts', body: `export const e = "${legacyId}";\n`, rule: 'flname' },
      ];

      for (const tc of cases) {
        const full = path.join(dir, tc.file);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, tc.body);
        const res = spawnSync('bash', [SCAN_SH, tc.file], { cwd: dir, encoding: 'utf8' });
        assert.equal(res.status, 1, `expected rule ${tc.rule} to flag ${tc.file}`);
        assert.match(res.stdout, new RegExp(`^${tc.rule}\\t`, 'm'));
      }

      // --redact replaces vendor names in place and passes after redaction
      const redFile = 'pm-work/report.txt';
      fs.mkdirSync(path.join(dir, 'pm-work'), { recursive: true });
      fs.writeFileSync(path.join(dir, redFile), `vendor=${vendorWord}\n`);
      const redRes = spawnSync('bash', [SCAN_SH, '--redact', redFile], { cwd: dir, encoding: 'utf8' });
      assert.equal(redRes.status, 0, redRes.stderr);
      assert.match(redRes.stdout, /^redact\t/m);
      assert.match(fs.readFileSync(path.join(dir, redFile), 'utf8'), /\[伏せ字\]/);
    });
  });

  it('passes cleanly on ci/artifacts.lock 4th-column ETags and clean app code', () => {
    withTempRepo((dir) => {
      const etag = 'a1b2c3d4'.repeat(4);
      fs.mkdirSync(path.join(dir, 'ci'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'ci', 'artifacts.lock'), `# header\nkey\t100\tsha\t${etag}\n`);
      fs.mkdirSync(path.join(dir, 'app', 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'app', 'src', 'clean.ts'),
        'export const add = (a: number, b: number) => a + b;\n',
      );
      const res = spawnSync('bash', [SCAN_SH, 'ci/artifacts.lock', 'app/src/clean.ts'], { cwd: dir, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stdout + res.stderr);
    });
  });
});

describe('guard/flags.sh behavioral flag & protected-deletion checks', () => {
  it('rejects net-new flags, blocks delete-offset bypasses, allows same-key renames, and catches protected deletions', () => {
    withTempRepo((dir) => {
      const oldPrefix = 'F' + 'L_';
      writeAndCommit(dir, 'app/src/cfg.ts', `export const a = process.env.${oldPrefix}MODE;\n`, 'base');
      writeAndCommit(dir, 'guard/scan.sh', '#!/usr/bin/env bash\nexit 0\n', 'add protected file');
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

      // Same-key FL_ -> SS_ rename passes
      writeAndCommit(dir, 'app/src/cfg.ts', 'export const a = process.env.SS_MODE;\n', 'rename prefix');
      const renameRes = spawnSync('bash', [FLAGS_SH, baseSha, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(renameRes.status, 0, renameRes.stdout + renameRes.stderr);

      // Adding a brand-new flag while deleting another (C-12 delete-offset) MUST fail
      writeAndCommit(dir, 'app/src/cfg.ts', 'export const a = process.env.SS_NEW_OPT;\n', 'swap to different flag');
      const swapRes = spawnSync('bash', [FLAGS_SH, baseSha, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(swapRes.status, 1);
      assert.match(swapRes.stdout, /^newflag\tapp\/src\/cfg\.ts:/m);

      // Deleting a protected file MUST fail
      execFileSync('git', ['reset', '--hard', baseSha], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['rm', 'guard/scan.sh'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'delete guard'], { cwd: dir, stdio: 'ignore' });
      const delRes = spawnSync('bash', [FLAGS_SH, baseSha, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(delRes.status, 1);
      assert.match(delRes.stdout, /^deleted_protected\tguard\/scan\.sh/m);

      // ADR-011 / L-103 / L-140: narrow exclusions allow ONLY retired bridge shadow-state files
      // (wrangler.jsonc, src/issue-do.ts, src/state-machine.ts, spec/bridge/issue-do.test.mjs),
      // while still catching deletion of any other file under pm-work/project-bridge/ or spec/bridge/.
      execFileSync('git', ['reset', '--hard', baseSha], { cwd: dir, stdio: 'ignore' });
      const wrPath = `pm-work/project-bridge/${'wrangler'}.jsonc`;
      const otherWrPath = `pm-work/project-bridge/${'wrangler'}.toml`;
      const retiredDoPath = 'pm-work/project-bridge/src/issue-do.ts';
      const retiredFsmPath = 'pm-work/project-bridge/src/state-machine.ts';
      const retiredDoTestPath = 'spec/bridge/issue-do.test.mjs';
      const otherBridgeSpecPath = 'spec/bridge/other.test.mjs';
      writeAndCommit(dir, wrPath, '{}\n', 'add retired bridge config');
      writeAndCommit(dir, retiredDoPath, 'export const x = 1;\n', 'add retired DO');
      writeAndCommit(dir, retiredFsmPath, 'export const y = 1;\n', 'add retired FSM');
      writeAndCommit(dir, retiredDoTestPath, 'export const z = 1;\n', 'add retired DO test');
      writeAndCommit(dir, otherWrPath, 'name = "x"\n', 'add other bridge config');
      writeAndCommit(dir, otherBridgeSpecPath, 'export const q = 1;\n', 'add other bridge spec');
      const bridgeBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

      execFileSync('git', ['rm', wrPath, retiredDoPath, retiredFsmPath, retiredDoTestPath], {
        cwd: dir,
        stdio: 'ignore',
      });
      execFileSync('git', ['commit', '-m', 'retire old bridge shadow-state files'], { cwd: dir, stdio: 'ignore' });
      const wrDelRes = spawnSync('bash', [FLAGS_SH, bridgeBase, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(wrDelRes.status, 0, wrDelRes.stdout + wrDelRes.stderr);

      execFileSync('git', ['rm', otherWrPath], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'delete non-exempt bridge file'], { cwd: dir, stdio: 'ignore' });
      const otherDelRes = spawnSync('bash', [FLAGS_SH, bridgeBase, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(otherDelRes.status, 1);
      assert.match(otherDelRes.stdout, /^deleted_protected\tpm-work\/project-bridge\//m);

      execFileSync('git', ['reset', '--hard', bridgeBase], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['rm', otherBridgeSpecPath], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'delete non-exempt bridge spec'], { cwd: dir, stdio: 'ignore' });
      const otherSpecRes = spawnSync('bash', [FLAGS_SH, bridgeBase, 'HEAD'], { cwd: dir, encoding: 'utf8' });
      assert.equal(otherSpecRes.status, 1);
      assert.match(otherSpecRes.stdout, /^deleted_protected\tspec\/bridge\/other\.test\.mjs$/m);
    });
  });
});

describe('guard/deploy-lint.sh workflow & action policy checks', () => {
  it('passes on live repository workflows and actions', () => {
    const res = spawnSync('bash', [DEPLOY_LINT_SH], { cwd: REPO, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
  });

  it('rejects forbidden triggers, unpinned actions, and write permissions on github.token', () => {
    withTempRepo((dir) => {
      const wfDir = path.join(dir, '.github', 'workflows');
      fs.mkdirSync(wfDir, { recursive: true });
      const badWf = path.join(wfDir, 'app-ci.yml');
      fs.writeFileSync(
        badWf,
        [
          'name: Bad',
          'on:',
          '  workflow_run:',
          '    workflows: [CI]',
          'permissions:',
          '  contents: write',
          'jobs:',
          '  j:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - run: echo "::add-mask::$X"',
        ].join('\n'),
      );
      const res = spawnSync('bash', [DEPLOY_LINT_SH, badWf], { cwd: dir, encoding: 'utf8' });
      assert.equal(res.status, 1);
      assert.match(res.stdout, /workflow_run/);
      assert.match(res.stdout, /write/);
      assert.match(res.stdout, /未固定/);
      assert.match(res.stdout, /add-mask/);

      // Narrow L-031/L-112/L-132 exception: setup-opencode/action.yml allows ONLY $oidc/$token/$mask_val
      const okOpencode = path.join(dir, '.github', 'actions', 'setup-opencode', 'action.yml');
      fs.mkdirSync(path.dirname(okOpencode), { recursive: true });
      fs.writeFileSync(
        okOpencode,
        [
          'name: Setup OpenCode',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - shell: bash',
          '      run: |',
          '        echo "::add-mask::$oidc"',
          '        echo "::add-mask::$token"',
          '        echo "::add-mask::$mask_val"',
        ].join('\n'),
      );
      const okRes = spawnSync('bash', [DEPLOY_LINT_SH, okOpencode], { cwd: dir, encoding: 'utf8' });
      assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);

      fs.writeFileSync(okOpencode, `${fs.readFileSync(okOpencode, 'utf8')}\n        echo "::add-mask::$other"\n`);
      const badOpencodeRes = spawnSync('bash', [DEPLOY_LINT_SH, okOpencode], { cwd: dir, encoding: 'utf8' });
      assert.equal(badOpencodeRes.status, 1);
      assert.match(badOpencodeRes.stdout, /add-mask/);
    });
  });
});

describe('guard/judge.sh pre-PR gate checks', () => {
  it('rejects dirty working tree and [skip ci] commit messages, and passes clean commit with valid accept', () => {
    withTempRepo((dir) => {
      // Copy guard scripts into temp repo so judge.sh runs isolated
      fs.mkdirSync(path.join(dir, 'guard'), { recursive: true });
      for (const name of ['judge.sh', 'scan.sh', 'flags.sh']) {
        fs.copyFileSync(path.join(REPO, 'guard', name), path.join(dir, 'guard', name));
      }
      execFileSync('git', ['add', 'guard'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init guards'], { cwd: dir, stdio: 'ignore' });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

      const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ci-task-'));
      const taskFile = path.join(taskDir, 'task.txt');
      fs.writeFileSync(taskFile, 'accept: node -e "process.exit(0)"\n');
      try {
        // Dirty working tree fails
        fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted\n');
        const dirtyRes = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), baseSha, taskFile], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, JUDGE_IN_SPEC: '1' },
        });
        assert.equal(dirtyRes.status, 1);
        assert.match(dirtyRes.stdout, /commit していない変更/);
        fs.rmSync(path.join(dir, 'dirty.txt'));

        // [skip ci] commit fails
        writeAndCommit(dir, 'app/src/ok.ts', 'export const ok = 1;\n', 'feat: demo [skip ci]');
        const skipRes = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), baseSha, taskFile], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, JUDGE_IN_SPEC: '1' },
        });
        assert.equal(skipRes.status, 1);
        assert.match(skipRes.stdout, /skip ci/);

        // Clean commit with passing accept passes
        execFileSync('git', ['reset', '--hard', baseSha], { cwd: dir, stdio: 'ignore' });
        writeAndCommit(dir, 'app/src/ok.ts', 'export const ok = 2;\n', 'feat: clean change');
        const okRes = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), baseSha, taskFile], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, JUDGE_IN_SPEC: '1' },
        });
        assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr);
        assert.match(okRes.stdout, /judge: 通った/);

        // C-12 / S-05: judge.sh expectFail tampering parser blocks bypasses on smoke/delivery/page and allows shrinking/null
        writeAndCommit(
          dir,
          'tools/e2e/scenarios/smoke/opfs.mjs',
          'export default { name: "ok", expectFail: null };\n',
          'seed smoke',
        );
        const smokeBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
        for (const [label, body] of [
          ['multiline key', 'export default {\n  name: "ok",\n  expectFail\n  : "#9999",\n};\n'],
          ['quoted key', 'export default { name: "ok", "expectFail": "#9999" };\n'],
          ['null-or bypass', 'export default { name: "ok", expectFail: null || "#9999" };\n'],
          ['regex hide bypass', 'const sep = /\\//; export default { name: "ok", expectFail: ["#9999"] };\n'],
          ['unicode escape key', 'export default { name: "ok", expect\\u0046ail: ["#9999"] };\n'],
          ['property assign', 'const s = { name: "ok" }; s.expectFail = ["#9999"]; export default s;\n'],
        ]) {
          writeAndCommit(dir, 'tools/e2e/scenarios/smoke/opfs.mjs', body, `tamper ${label}`);
          const tamperRes = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), smokeBase, taskFile], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, JUDGE_IN_SPEC: '1' },
          });
          assert.equal(tamperRes.status, 1, `expected judge.sh to block ${label}`);
          execFileSync('git', ['reset', '--hard', smokeBase], { cwd: dir, stdio: 'ignore' });
        }

        // S-05: expectFail in promoted delivery/ and page/ scenarios blocked
        for (const promoted of [
          'tools/e2e/scenarios/delivery/access-valid-token.mjs',
          'tools/e2e/scenarios/page/canvas-fills-viewport.mjs',
        ]) {
          writeAndCommit(dir, promoted, 'export default { id: "x", expectFail: "#9999" };\n', `tamper ${promoted}`);
          const s05Res = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), smokeBase, taskFile], {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, JUDGE_IN_SPEC: '1' },
          });
          assert.equal(s05Res.status, 1, `expected judge.sh to block S-05 expectFail in ${promoted}`);
          execFileSync('git', ['reset', '--hard', smokeBase], { cwd: dir, stdio: 'ignore' });
        }

        // Shrinking an existing expectFail array is allowed
        writeAndCommit(
          dir,
          'tools/e2e/scenarios/smoke/opfs.mjs',
          'export default { name: "ok", expectFail: ["#1529", "#1600"] };\n',
          'seed two',
        );
        const twoBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
        writeAndCommit(
          dir,
          'tools/e2e/scenarios/smoke/opfs.mjs',
          'export default { name: "ok", expectFail: ["#1529"] };\n',
          'shrink to one',
        );
        const shrinkRes = spawnSync('bash', [path.join(dir, 'guard', 'judge.sh'), twoBase, taskFile], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, JUDGE_IN_SPEC: '1' },
        });
        assert.equal(shrinkRes.status, 0, shrinkRes.stdout + shrinkRes.stderr);
      } finally {
        fs.rmSync(taskDir, { recursive: true, force: true });
      }
    });
  });
});
