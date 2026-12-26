// spec/ci/run-perf-gate-mode.test.mjs
// Behavioral & structural tests for .github/actions/run-perf-gate trusted-operator C-03 HEAD mode:
// 1) action.yml wiring, script hardening, and static transitive-import closure of tools/perf-gate/run.mjs against isPerfDep.
// 2) resolve-perf-gate-mode.sh fail-closed mode resolution across pull_request, merge_group, forks, untrusted/worker/dependabot branches, stale bases, and API anomalies.
// 3) run-gate.sh execution isolation (detached origin/main worktree in main mode; HEAD run.mjs + independent origin/main calibrateCpu/eval.mjs/baseline.json enforcement in head mode; direct push mode).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './parse-yaml.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const ACTION_DIR = path.join(REPO, '.github', 'actions', 'run-perf-gate');
const ACTION_YML = path.join(ACTION_DIR, 'action.yml');
const RESOLVE_SH = path.join(ACTION_DIR, 'resolve-perf-gate-mode.sh');
const RUN_GATE_SH = path.join(ACTION_DIR, 'run-gate.sh');

const REPO_NAME = 'signature-studio/signature-studio';
const HEAD_SHA = '1111111111111111111111111111111111111111';
const OTHER_SHA = '2222222222222222222222222222222222222222';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

function runGit(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'gpg.program=/bin/true', ...args],
    { cwd, env: GIT_ENV, encoding: 'utf8' },
  );
}

function writeFile(root, rel, content, mode) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  if (mode !== undefined) fs.chmodSync(full, mode);
}

function copyRepoFile(root, rel) {
  const src = path.join(REPO, rel);
  const dst = path.join(root, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, fs.statSync(src).mode);
}

function collectTransitiveRelativeImports(entryRel) {
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const full = path.join(REPO, rel);
    if (!fs.existsSync(full)) return;
    const src = fs.readFileSync(full, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s+['"](\.\.?\/[^'"]+)['"]/g)) {
      walk(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    }
  };
  walk(entryRel);
  return [...seen].sort();
}

function makePr({
  number = 42,
  login = 'pycabbage',
  userType = 'User',
  headRef = 'v3/perf-gate-tuning',
  baseRef = 'main',
  headRepo = REPO_NAME,
  baseRepo = REPO_NAME,
  isCrossRepository = false,
  changedFiles = 1,
} = {}) {
  return {
    number,
    isCrossRepository,
    changed_files: changedFiles,
    user: { login, type: userType },
    head: { ref: headRef, sha: HEAD_SHA, repo: { full_name: headRepo } },
    base: { ref: baseRef, repo: { full_name: baseRepo } },
  };
}

function healthyMeasured(overrides = {}) {
  return {
    p1: {
      wasmBrBytes: 16_500_000,
      seedBrBytes: 28_500_000,
      bootTransferBrBytes: 60_800_000,
      aotCoveragePct: 98.49,
      firstPixelMs: 5900,
      engineIdleMs: 20_300,
      startStalls: 0,
      bootInterpInsns: 171_600,
      engineMemoryBytes: 1_649_410_048,
      rssMb: 2469.85,
      osWorkerCount: 4,
      ...overrides.p1,
    },
    p2: {
      playlistPresentFps: 9.6,
      playlistUniqueVisualFps: 9.6,
      playlistFrameCpuMs: 1.2,
      playlistLatencyP95Ms: 60,
      playlistTailMotionMs: 40,
      playlistEdgeDiffShare: 0.005,
      playlistExposedBlank: 0,
      playlistUploadsPerPresent: 4,
      playlistUploadBytesPerPresent: 500_000,
      playlistGlCallsPerPresent: 36,
      playlistInterpInsns: 0,
      pianoRollPresentFps: 12,
      pianoRollUniqueVisualFps: 12,
      pianoRollFrameCpuMs: 1.2,
      pianoRollTailMotionMs: 40,
      pianoRollEdgeDiffShare: 0.005,
      pianoRollUploadsPerPresent: 4,
      pianoRollUploadBytesPerPresent: 500_000,
      pianoRollGlCallsPerPresent: 36,
      pianoRollInterpInsns: 0,
      ledFadeOutMs: 250,
      ledFadeInMs: 250,
      ledInterpInsns: 0,
      menuLatencyMedianMs: 45,
      menuInterpInsns: 0,
      ...overrides.p2,
    },
    p3: {
      underrunQuanta: 0,
      gapFrames: 0,
      engineSkippedFrames: 0,
      engineLateWriteLost: 0,
      nonSilentQuanta: 1000,
      asioCpuPctAvg: 12,
      asioCpuPctP95: 18,
      asioOver100: 0,
      uiBusyPct: 5,
      audioInterpInsns: 0,
      ...overrides.p3,
    },
    hotInterpTop: [],
  };
}

function createResolveFixture(tmp) {
  const originDir = path.join(tmp, 'origin.git');
  const workDir = path.join(tmp, 'work');
  const binDir = path.join(tmp, 'bin');
  const runnerTemp = path.join(tmp, 'runner-temp');
  fs.mkdirSync(originDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(runnerTemp, { recursive: true });

  runGit(originDir, ['init', '--bare', '-b', 'main']);
  runGit(workDir, ['init', '-b', 'main']);
  runGit(workDir, ['remote', 'add', 'origin', originDir]);

  for (const rel of [
    'tools/harness/constants.mjs',
    'tools/harness/diff-review.mjs',
    'tools/harness/auto-merge-gate.mjs',
    'tools/harness/verify-merge-group.mjs',
    'tools/harness/setup-trusted-ref.sh',
    'tools/perf-gate/eval.mjs',
    'tools/perf-gate/baseline.json',
  ]) {
    copyRepoFile(workDir, rel);
  }
  writeFile(workDir, 'tools/perf-gate/run.mjs', '// origin/main run.mjs\n');
  writeFile(workDir, 'app/src/main.ts', 'export const v = 1;\n');
  runGit(workDir, ['add', '.']);
  runGit(workDir, ['commit', '-m', 'init main']);
  runGit(workDir, ['push', '-u', 'origin', 'main']);

  // Mock gh binary serving JSON fixtures from $MOCK_GH_FIXTURE and logging calls to $MOCK_GH_LOG.
  writeFile(
    binDir,
    'gh',
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (process.env.MOCK_GH_LOG) fs.appendFileSync(process.env.MOCK_GH_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'auth' && args[1] === 'git-credential') process.exit(0);
const cfg = JSON.parse(fs.readFileSync(process.env.MOCK_GH_FIXTURE, 'utf8'));
if (cfg.failAll) process.exit(1);
if (args[0] === 'api' && args[1] === 'graphql') {
  if (cfg.graphqlFail) process.exit(1);
  process.stdout.write(JSON.stringify(cfg.graphql ?? { data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }));
  process.exit(0);
}
const endpoint = args.find((a) => a.startsWith('repos/')) || '';
const mFiles = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)\\/files/.exec(endpoint);
if (mFiles) {
  const num = mFiles[1];
  const pages = cfg.filesPages?.[num] ?? [cfg.files?.[num] ?? []];
  for (const page of pages) process.stdout.write(JSON.stringify(page) + '\\n');
  process.exit(0);
}
const mPr = /^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/.exec(endpoint);
if (mPr) {
  const pr = cfg.prs?.[mPr[1]];
  if (!pr) process.exit(1);
  process.stdout.write(JSON.stringify(pr));
  process.exit(0);
}
process.exit(1);
`,
    0o755,
  );

  const runResolve = ({ eventName, eventPayload, ghFixture = {}, repo = REPO_NAME } = {}) => {
    const evPath = path.join(runnerTemp, 'event.json');
    const outPath = path.join(runnerTemp, 'gh-output.txt');
    const fixturePath = path.join(runnerTemp, 'gh-fixture.json');
    const logPath = path.join(runnerTemp, 'gh-calls.log');
    fs.writeFileSync(evPath, JSON.stringify(eventPayload));
    fs.writeFileSync(outPath, '');
    fs.writeFileSync(fixturePath, JSON.stringify(ghFixture));
    fs.writeFileSync(logPath, '');

    const res = spawnSync('bash', [RESOLVE_SH], {
      cwd: workDir,
      encoding: 'utf8',
      env: {
        ...GIT_ENV,
        PATH: `${binDir}:${process.env.PATH}`,
        GH_TOKEN: 'dummy-token',
        GITHUB_REPOSITORY: repo,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: evPath,
        RUNNER_TEMP: runnerTemp,
        GITHUB_OUTPUT: outPath,
        MOCK_GH_FIXTURE: fixturePath,
        MOCK_GH_LOG: logPath,
      },
    });
    const out = fs.readFileSync(outPath, 'utf8').trim();
    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, out, calls };
  };

  return { originDir, workDir, binDir, runnerTemp, runResolve };
}

describe('.github/actions/run-perf-gate trusted-operator C-03 HEAD mode', () => {
  it('wires resolve-perf-gate-mode.sh and PERF_GATE_USE_HEAD in action.yml, scrubs tokens on setup-trusted-ref.sh, and covers 100% of tools/perf-gate/run.mjs transitive imports', () => {
    const doc = parseYaml(fs.readFileSync(ACTION_YML, 'utf8'));
    const steps = doc?.runs?.steps ?? [];
    const modeStep = steps.find((s) => s.id === 'perf-gate-mode');
    assert.ok(modeStep, 'action.yml must declare id: perf-gate-mode step');
    assert.equal(modeStep.if, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    assert.match(String(modeStep.run ?? ''), /resolve-perf-gate-mode\.sh/);
    assert.equal(modeStep.env?.GH_TOKEN, '${{ github.token }}');

    const gateStep = steps.find((s) => String(s.run ?? '').includes('run-gate.sh'));
    assert.ok(gateStep, 'action.yml must execute run-gate.sh');
    assert.equal(gateStep.env?.PERF_GATE_USE_HEAD, '${{ steps.perf-gate-mode.outputs.use_head }}');

    for (const p of [RESOLVE_SH, RUN_GATE_SH]) {
      assert.ok((fs.statSync(p).mode & 0o111) !== 0, `${path.basename(p)} must be executable`);
      const text = fs.readFileSync(p, 'utf8');
      assert.match(text, /^set -euo pipefail$/m, `${path.basename(p)} must enable set -euo pipefail`);
    }
    const resolveText = fs.readFileSync(RESOLVE_SH, 'utf8');
    assert.match(
      resolveText,
      /\+refs\/heads\/main:refs\/remotes\/origin\/main/,
      'resolve-perf-gate-mode.sh must force-update shallow origin/main refspec',
    );
    assert.match(
      resolveText,
      /scrub_ref=\(env -u GITHUB_OUTPUT -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_STEP_SUMMARY -u GH_TOKEN -u GITHUB_TOKEN\)/,
      'resolve-perf-gate-mode.sh must scrub GITHUB_OUTPUT/GH_TOKEN/GITHUB_TOKEN before running setup-trusted-ref.sh',
    );
    assert.match(
      resolveText,
      /"\$\{scrub_ref\[@\]\}" bash tools\/harness\/setup-trusted-ref\.sh create/,
      'resolve-perf-gate-mode.sh must run setup-trusted-ref.sh create under scrub_ref',
    );
    assert.match(
      resolveText,
      /"\$\{scrub_ref\[@\]\}" bash tools\/harness\/setup-trusted-ref\.sh cleanup/,
      'resolve-perf-gate-mode.sh must run setup-trusted-ref.sh cleanup under scrub_ref',
    );

    // Every static relative import reachable from tools/perf-gate/run.mjs MUST be covered by isPerfDep in resolve-perf-gate-mode.sh.
    const prefixMatches = [...resolveText.matchAll(/p\.startsWith\("([^"]+)"\)/g)].map((m) => m[1]);
    const exactMatches = new Set([...resolveText.matchAll(/p === "([^"]+)"/g)].map((m) => m[1]));
    const transitiveFiles = collectTransitiveRelativeImports('tools/perf-gate/run.mjs');
    assert.ok(transitiveFiles.length >= 10, 'expected non-trivial transitive import graph for tools/perf-gate/run.mjs');
    for (const rel of transitiveFiles) {
      const covered = exactMatches.has(rel) || prefixMatches.some((pre) => rel.startsWith(pre));
      assert.equal(covered, true, `resolve-perf-gate-mode.sh isPerfDep missing transitive import: ${rel}`);
    }
  });

  it('resolve-perf-gate-mode.sh resolves pull_request cases fail-closed (trusted operator vs agent/issue-*, untrusted, fork, stale base, API tampering)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-perf-mode-pr-'));
    try {
      const fx = createResolveFixture(tmp);

      // 1. Trusted operator NOT editing tools/perf-gate/ -> fast-path use_head=false with 0 gh API calls.
      writeFile(fx.workDir, 'app/src/main.ts', 'export const v = 2;\n');
      runGit(fx.workDir, ['add', 'app/src/main.ts']);
      runGit(fx.workDir, ['commit', '-m', 'app only']);
      const appOnly = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 101 }) },
        ghFixture: {
          prs: { 101: makePr({ number: 101, changedFiles: 1 }) },
          files: { 101: [{ filename: 'app/src/main.ts' }] },
        },
      });
      assert.equal(appOnly.status, 0, appOnly.stderr);
      assert.equal(appOnly.out, 'use_head=false');
      assert.equal(appOnly.calls.length, 0, 'unchanged tools/perf-gate/ must short-circuit without gh API calls');

      // 2. Trusted operator editing tools/perf-gate/run.mjs -> use_head=true!
      writeFile(fx.workDir, 'tools/perf-gate/run.mjs', '// trusted HEAD run.mjs\n');
      runGit(fx.workDir, ['add', 'tools/perf-gate/run.mjs']);
      runGit(fx.workDir, ['commit', '-m', 'edit perf-gate']);
      const trustedOk = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 102 }) },
        ghFixture: {
          prs: { 102: makePr({ number: 102, changedFiles: 2 }) },
          files: { 102: [{ filename: 'app/src/main.ts' }, { filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(trustedOk.status, 0, trustedOk.stderr);
      assert.equal(trustedOk.out, 'use_head=true');

      // 2b. Trusted operator renaming away from tools/perf-gate/ (previous_filename) -> use_head=true!
      const trustedRename = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 103 }) },
        ghFixture: {
          prs: { 103: makePr({ number: 103, changedFiles: 1 }) },
          files: { 103: [{ filename: 'tools/other/run.mjs', previous_filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(trustedRename.status, 0, trustedRename.stderr);
      assert.equal(trustedRename.out, 'use_head=true');

      // 3. Stale base: HEAD differs from origin/main in git diff, but PR's own /files does NOT touch tools/perf-gate/ -> use_head=false!
      const staleBase = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 104 }) },
        ghFixture: {
          prs: { 104: makePr({ number: 104, changedFiles: 1 }) },
          files: { 104: [{ filename: 'app/src/main.ts' }] },
        },
      });
      assert.equal(staleBase.status, 0, staleBase.stderr);
      assert.equal(staleBase.out, 'use_head=false');

      // 4. Fail-closed negative matrix (every case MUST emit use_head=false even though HEAD modified tools/perf-gate/run.mjs).
      const negativeCases = [
        [
          'worker bot on agent/issue-*',
          makePr({
            number: 201,
            login: 'oc-worker-for-signature-studio[bot]',
            userType: 'Bot',
            headRef: 'agent/issue-3135',
          }),
        ],
        [
          'trusted operator on agent/issue-* branch',
          makePr({ number: 202, login: 'pycabbage', userType: 'User', headRef: 'agent/issue-3135' }),
        ],
        [
          'dependabot bot on dependabot/*',
          makePr({
            number: 203,
            login: 'dependabot[bot]',
            userType: 'Bot',
            headRef: 'dependabot/npm_and_yarn/app/foo',
          }),
        ],
        [
          'trusted operator on dependabot/* branch',
          makePr({ number: 204, login: 'pycabbage', userType: 'User', headRef: 'dependabot/test' }),
        ],
        [
          'untrusted human actor',
          makePr({ number: 205, login: 'outsider', userType: 'User', headRef: 'feat/perf-hack' }),
        ],
        [
          'trusted login with Bot user.type',
          makePr({ number: 206, login: 'pycabbage', userType: 'Bot', headRef: 'v3/perf' }),
        ],
        ['fork PR (isCrossRepository=true)', makePr({ number: 207, login: 'pycabbage', isCrossRepository: true })],
        [
          'fork PR (different head.repo.full_name)',
          makePr({ number: 208, login: 'pycabbage', headRepo: 'evil/signature-studio' }),
        ],
        ['non-main base branch (stacked PR)', makePr({ number: 209, login: 'pycabbage', baseRef: 'agent/issue-99' })],
      ];
      for (const [label, prObj] of negativeCases) {
        const res = fx.runResolve({
          eventName: 'pull_request',
          eventPayload: { pull_request: prObj },
          ghFixture: {
            prs: { [prObj.number]: prObj },
            files: { [prObj.number]: [{ filename: 'tools/perf-gate/run.mjs' }] },
          },
        });
        assert.equal(res.status, 0, `${label}: ${res.stderr}`);
        assert.equal(res.out, 'use_head=false', `${label} must fail closed to use_head=false`);
      }

      // 5. changed_files mismatch, missing changed_files, gh failure, empty repo, and non-PR/MG event -> use_head=false!
      const mismatch = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 210, changedFiles: 2 }) },
        ghFixture: {
          prs: { 210: makePr({ number: 210, changedFiles: 2 }) },
          files: { 210: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(mismatch.status, 0);
      assert.equal(mismatch.out, 'use_head=false');

      const noChangedFiles = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 211 }) },
        ghFixture: {
          prs: { 211: { ...makePr({ number: 211 }), changed_files: undefined } },
          files: { 211: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(noChangedFiles.status, 0);
      assert.equal(noChangedFiles.out, 'use_head=false');

      const ghFail = fx.runResolve({
        eventName: 'pull_request',
        eventPayload: { pull_request: makePr({ number: 212 }) },
        ghFixture: { failAll: true },
      });
      assert.equal(ghFail.status, 0);
      assert.equal(ghFail.out, 'use_head=false');

      const wrongEvent = fx.runResolve({
        eventName: 'push',
        eventPayload: { pull_request: makePr({ number: 213 }) },
        ghFixture: {
          prs: { 213: makePr({ number: 213 }) },
          files: { 213: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(wrongEvent.status, 0);
      assert.equal(wrongEvent.out, 'use_head=false');

      const emptyRepo = fx.runResolve({
        eventName: 'pull_request',
        repo: '',
        eventPayload: { pull_request: makePr({ number: 214, headRepo: '', baseRepo: '' }) },
        ghFixture: {
          prs: { 214: makePr({ number: 214, headRepo: '', baseRepo: '' }) },
          files: { 214: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(emptyRepo.status, 0);
      assert.equal(emptyRepo.out, 'use_head=false');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolve-perf-gate-mode.sh resolves merge_group queues accurately and blocks non-operator perf-gate or transitive dep changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-perf-mode-mg-'));
    try {
      const fx = createResolveFixture(tmp);
      writeFile(fx.workDir, 'tools/perf-gate/run.mjs', '// trusted HEAD run.mjs\n');
      runGit(fx.workDir, ['add', 'tools/perf-gate/run.mjs']);
      runGit(fx.workDir, ['commit', '-m', 'edit perf-gate']);

      const mgEvent = (headSha = HEAD_SHA, headRef = 'refs/heads/gh-readonly-queue/main/pr-302-abc') => ({
        merge_group: { head_sha: headSha, base_ref: 'refs/heads/main', head_ref: headRef },
      });
      const mqResp = (entries) => ({
        data: {
          repository: {
            mergeQueue: {
              entries: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: entries.map(([oid, num]) => ({ headCommit: { oid }, pullRequest: { number: num } })),
              },
            },
          },
        },
      });

      const prTrusted = makePr({ number: 301, login: 'pycabbage', headRef: 'v3/perf-fix', changedFiles: 1 });
      const prWorkerApp = makePr({
        number: 302,
        login: 'oc-worker-for-signature-studio[bot]',
        userType: 'Bot',
        headRef: 'agent/issue-400',
        changedFiles: 1,
      });

      // 1. Single trusted operator PR in merge_group -> use_head=true.
      const single = fx.runResolve({
        eventName: 'merge_group',
        eventPayload: mgEvent(HEAD_SHA, 'refs/heads/gh-readonly-queue/main/pr-301-abc'),
        ghFixture: {
          graphql: mqResp([[HEAD_SHA, 301]]),
          prs: { 301: prTrusted },
          files: { 301: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(single.status, 0, single.stderr);
      assert.equal(single.out, 'use_head=true');

      // 2. Trusted operator perf-gate PR (#301) followed by worker app/src PR (#302) -> use_head=true.
      const stackedApp = fx.runResolve({
        eventName: 'merge_group',
        eventPayload: mgEvent(HEAD_SHA),
        ghFixture: {
          graphql: mqResp([
            [OTHER_SHA, 301],
            [HEAD_SHA, 302],
          ]),
          prs: { 301: prTrusted, 302: prWorkerApp },
          files: {
            301: [{ filename: 'tools/perf-gate/run.mjs' }],
            302: [{ filename: 'app/src/engine/desk.ts' }],
          },
        },
      });
      assert.equal(stackedApp.status, 0, stackedApp.stderr);
      assert.equal(stackedApp.out, 'use_head=true');

      // 3. Non-operator PR in merge_group touching tools/perf-gate/ OR any transitive perf-gate dep -> use_head=false!
      for (const badPath of [
        'tools/perf-gate/baseline.json',
        'tools/e2e/lib/browser.mjs',
        'tools/boot-check/cdp.mjs',
        'tools/p3-audio-probe/waveform.mjs',
        'app/scripts/lib/chromium-rss.mjs',
        'app/shared/headers.ts',
        'app/package.json',
        'app/package-lock.json',
        'app/wrangler.jsonc',
        'tools/harness/setup-trusted-ref.sh',
      ]) {
        const res = fx.runResolve({
          eventName: 'merge_group',
          eventPayload: mgEvent(HEAD_SHA),
          ghFixture: {
            graphql: mqResp([
              [OTHER_SHA, 301],
              [HEAD_SHA, 302],
            ]),
            prs: { 301: prTrusted, 302: prWorkerApp },
            files: {
              301: [{ filename: 'tools/perf-gate/run.mjs' }],
              302: [{ filename: badPath }],
            },
          },
        });
        assert.equal(res.status, 0, `${badPath}: ${res.stderr}`);
        assert.equal(res.out, 'use_head=false', `non-operator merge_group edit to ${badPath} must fail closed`);
      }

      // 4. head_sha absent from mergeQueue entries or GraphQL error -> use_head=false.
      const missingSha = fx.runResolve({
        eventName: 'merge_group',
        eventPayload: mgEvent(HEAD_SHA),
        ghFixture: {
          graphql: mqResp([[OTHER_SHA, 301]]),
          prs: { 301: prTrusted },
          files: { 301: [{ filename: 'tools/perf-gate/run.mjs' }] },
        },
      });
      assert.equal(missingSha.status, 0);
      assert.equal(missingSha.out, 'use_head=false');

      const gqlErr = fx.runResolve({
        eventName: 'merge_group',
        eventPayload: mgEvent(HEAD_SHA),
        ghFixture: { graphqlFail: true },
      });
      assert.equal(gqlErr.status, 0);
      assert.equal(gqlErr.out, 'use_head=false');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('run-gate.sh isolates main mode to detached origin/main worktree and enforces independent origin/main calibrateCpu, eval.mjs, and baseline.json in head mode', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-perf-run-gate-'));
    try {
      const originDir = path.join(tmp, 'origin.git');
      const workDir = path.join(tmp, 'work');
      const binDir = path.join(tmp, 'bin');
      const runnerTemp = path.join(tmp, 'runner-temp');
      const summaryFile = path.join(tmp, 'step-summary.md');
      fs.mkdirSync(originDir, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(runnerTemp, { recursive: true });
      fs.writeFileSync(summaryFile, '');

      // Stub npm and npx so run-gate.sh never hits the network.
      writeFile(binDir, 'npm', '#!/usr/bin/env bash\nexit 0\n', 0o755);
      writeFile(binDir, 'npx', '#!/usr/bin/env bash\nexit 0\n', 0o755);

      runGit(originDir, ['init', '--bare', '-b', 'main']);
      runGit(workDir, ['init', '-b', 'main']);
      runGit(workDir, ['remote', 'add', 'origin', originDir]);

      copyRepoFile(workDir, 'tools/harness/setup-trusted-ref.sh');
      copyRepoFile(workDir, 'tools/perf-gate/eval.mjs');
      // Pin fixture origin/main baseline calibration.refMs = 10_000 so real calibrateCpu() deterministically clamps to
      // minScale (0.85x) on any runner speed, proving forged payload calibMs/cpuScale cannot inflate cpuScaled budgets.
      const baseBaseline = JSON.parse(fs.readFileSync(path.join(REPO, 'tools', 'perf-gate', 'baseline.json'), 'utf8'));
      baseBaseline.calibration = { ...baseBaseline.calibration, refMs: 10_000, minScale: 0.85, maxScale: 1.8 };
      writeFile(workDir, 'tools/perf-gate/baseline.json', `${JSON.stringify(baseBaseline, null, 2)}\n`);
      writeFile(workDir, 'app/dist/index.html', '<html></html>\n');
      writeFile(workDir, 'app/worker/index.js', '// worker\n');
      writeFile(workDir, 'lift/out-app/bundle/manifest.json', '{}\n');
      writeFile(workDir, 'lift/out-app/host/marker.txt', 'ok\n');

      // origin/main run.mjs writes marker source="origin-main" and asserts sensitive env vars are scrubbed.
      writeFile(
        workDir,
        'tools/perf-gate/run.mjs',
        `import fs from 'node:fs';
const args = process.argv.slice(2);
const out = args[args.indexOf('--out') + 1];
if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GITHUB_OUTPUT) process.exit(9);
fs.writeFileSync(out, JSON.stringify({ source: 'origin-main', calibration: { calibMs: 50, cpuScale: 1 }, report: { pass: true, softwareRenderer: true } }));
`,
      );
      runGit(workDir, ['add', '.']);
      runGit(workDir, ['commit', '-m', 'init main']);
      runGit(workDir, ['push', '-u', 'origin', 'main']);

      // HEAD run.mjs writes configurable payload driven by fixture file (and records source="head").
      const behaviorFile = path.join(tmp, 'run-behavior.json');
      writeFile(
        workDir,
        'tools/perf-gate/run.mjs',
        `import fs from 'node:fs';
const args = process.argv.slice(2);
const out = args[args.indexOf('--out') + 1];
if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GITHUB_OUTPUT) process.exit(9);
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(behaviorFile)}, 'utf8'));
if (cfg.exitCode && cfg.exitCode !== 0) process.exit(cfg.exitCode);
if (!cfg.skipWrite) fs.writeFileSync(out, JSON.stringify({ source: 'head', ...cfg.payload }));
`,
      );
      // Tamper HEAD baseline.json to prove origin/main baseline.json is STILL enforced in HEAD mode!
      const headBaseline = JSON.parse(fs.readFileSync(path.join(workDir, 'tools/perf-gate/baseline.json'), 'utf8'));
      headBaseline.p1.rssMb.absMax = 999_999;
      writeFile(workDir, 'tools/perf-gate/baseline.json', `${JSON.stringify(headBaseline, null, 2)}\n`);
      runGit(workDir, ['add', 'tools/perf-gate/run.mjs', 'tools/perf-gate/baseline.json']);
      runGit(workDir, ['commit', '-m', 'head perf-gate']);

      const execGate = ({ eventName, useHead = '', behavior = {} }) => {
        fs.writeFileSync(behaviorFile, JSON.stringify(behavior));
        return spawnSync('bash', [RUN_GATE_SH], {
          cwd: workDir,
          encoding: 'utf8',
          env: {
            ...GIT_ENV,
            PATH: `${binDir}:${process.env.PATH}`,
            GITHUB_EVENT_NAME: eventName,
            PERF_GATE_USE_HEAD: useHead,
            PW_CACHE_HIT: 'true',
            GITHUB_STEP_SUMMARY: summaryFile,
            RUNNER_TEMP: runnerTemp,
            GH_TOKEN: 'must-be-scrubbed',
            GITHUB_TOKEN: 'must-be-scrubbed',
            GITHUB_OUTPUT: path.join(tmp, 'must-be-scrubbed'),
          },
        });
      };

      // 1. pull_request with PERF_GATE_USE_HEAD=false -> runs origin/main detached worktree!
      const prMain = execGate({ eventName: 'pull_request', useHead: 'false' });
      assert.equal(prMain.status, 0, prMain.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(runnerTemp, 'perf-gate.json'), 'utf8')).source, 'origin-main');
      assert.equal(fs.existsSync(path.join(runnerTemp, 'trusted-perf')), false, 'detached worktree must be cleaned up');

      // 2. merge_group with PERF_GATE_USE_HEAD='' -> runs origin/main detached worktree!
      const mgMain = execGate({ eventName: 'merge_group', useHead: '' });
      assert.equal(mgMain.status, 0, mgMain.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(runnerTemp, 'perf-gate.json'), 'utf8')).source, 'origin-main');

      // 3. pull_request with PERF_GATE_USE_HEAD=true and healthy measured payload -> executes HEAD & passes origin/main judge!
      const prHeadOk = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            calibration: { calibMs: 50, cpuScale: 1 },
            measured: healthyMeasured(),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.equal(prHeadOk.status, 0, prHeadOk.stderr);
      assert.match(prHeadOk.stdout, /executing trusted-operator HEAD tools\/perf-gate/);
      assert.match(prHeadOk.stderr, /trusted origin\/main judge PASSED.*cpuScale=0\.85x/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(runnerTemp, 'perf-gate.json'), 'utf8')).source, 'head');

      // 4. pull_request with PERF_GATE_USE_HEAD=true when HEAD run.mjs crashes -> fails immediately (prevents C-03 deadlock)!
      const prHeadCrash = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: { exitCode: 1 },
      });
      assert.notEqual(prHeadCrash.status, 0, 'broken HEAD run.mjs must fail PR CI before merge');

      // 5. pull_request with PERF_GATE_USE_HEAD=true when RSS exceeds origin/main ceiling (even though HEAD baseline.json was loosened) -> origin/main judge FAILS CLOSED!
      const prHeadRegressed = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            calibration: { calibMs: 50, cpuScale: 1 },
            measured: healthyMeasured({ p1: { rssMb: 9999 } }),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(
        prHeadRegressed.status,
        0,
        'origin/main judge must fail when measured RSS exceeds origin/main ceiling',
      );
      assert.match(prHeadRegressed.stderr, /trusted origin\/main judge FAILED.*p1\.rssMb/);

      // 6. Forged calibMs + cpuScale tampering: firstPixelMs=8500 is below absMaxSw=9500 and would pass at forged maxScale 1.8x (6000*1.4*1.8=15120),
      //    but trusted origin/main calibrateCpu() measures 0.85x (allowed 6000*1.4*0.85=7140ms) -> FAILS CLOSED!
      const prHeadCalibTamper = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            calibration: { calibMs: 999_999, cpuScale: 999 },
            measured: healthyMeasured({ p1: { firstPixelMs: 8500 } }),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(
        prHeadCalibTamper.status,
        0,
        'forged payload calibration.calibMs/cpuScale must not loosen origin/main cpuScaled budgets',
      );
      assert.match(prHeadCalibTamper.stderr, /trusted origin\/main judge FAILED.*cpuScale=0\.85x.*p1\.firstPixelMs/);

      // 7. softwareRenderer tampering: non-boolean values and conflicting top-level vs report flags fail closed,
      //    and softwareRenderer=false enforces stricter *Gpu ceilings (engineIdleMs <= 15000, asioOver100 <= 0)!
      for (const badSw of ['true', 1, null, undefined]) {
        const res = execGate({
          eventName: 'pull_request',
          useHead: 'true',
          behavior: {
            payload: {
              calibration: { calibMs: 50, cpuScale: 1 },
              measured: healthyMeasured(),
              report: { pass: true, softwareRenderer: badSw },
            },
          },
        });
        assert.notEqual(res.status, 0, `non-boolean softwareRenderer=${String(badSw)} must fail closed`);
        assert.match(res.stderr, /missing boolean report\.softwareRenderer/);
      }

      const prHeadConflictSw = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            softwareRenderer: false,
            measured: healthyMeasured(),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(prHeadConflictSw.status, 0, 'conflicting top-level vs report softwareRenderer must fail closed');
      assert.match(prHeadConflictSw.stderr, /conflicting softwareRenderer flags/);

      const prHeadGpuStrict = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            calibration: { calibMs: 50, cpuScale: 1 },
            // engineIdleMs=20_300 and asioOver100=5 pass *Sw ceilings but violate *Gpu ceilings (15000 / 0).
            measured: healthyMeasured({ p1: { engineIdleMs: 20_300 }, p3: { asioOver100: 5 } }),
            report: { pass: true, softwareRenderer: false },
          },
        },
      });
      assert.notEqual(prHeadGpuStrict.status, 0, 'softwareRenderer=false must enforce stricter *Gpu ceiling');
      assert.match(prHeadGpuStrict.stderr, /trusted origin\/main judge FAILED.*p1\.engineIdleMs/);
      assert.match(prHeadGpuStrict.stderr, /p3\.asioOver100/);

      // 8. Missing perf-gate.json, missing measured, non-null error, report.pass=false, or omitted required metric -> FAIL CLOSED!
      const prHeadSkipOut = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: { skipWrite: true },
      });
      assert.notEqual(prHeadSkipOut.status, 0, 'missing perf-gate.json must fail closed');

      const prHeadErrPayload = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            error: 'boot timeout',
            measured: healthyMeasured(),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(prHeadErrPayload.status, 0, 'non-null payload.error must fail closed');
      assert.match(prHeadErrPayload.stderr, /rejected error payload/);

      const prHeadReportFalse = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            measured: healthyMeasured(),
            report: { pass: false, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(prHeadReportFalse.status, 0, 'report.pass=false must fail closed');
      assert.match(prHeadReportFalse.stderr, /non-passing report\.pass/);

      const prHeadMissingMetric = execGate({
        eventName: 'pull_request',
        useHead: 'true',
        behavior: {
          payload: {
            measured: healthyMeasured({ p1: { rssMb: null } }),
            report: { pass: true, softwareRenderer: true },
          },
        },
      });
      assert.notEqual(prHeadMissingMetric.status, 0, 'missing/null p1.rssMb must fail closed');
      assert.match(prHeadMissingMetric.stderr, /trusted origin\/main judge FAILED.*p1\.rssMb/);

      // 9. push event -> runs HEAD run.mjs directly without invoking origin/main judge.
      const pushRes = execGate({
        eventName: 'push',
        useHead: '',
        behavior: {
          payload: { report: { pass: true } },
        },
      });
      assert.equal(pushRes.status, 0, pushRes.stderr);
      assert.equal(JSON.parse(fs.readFileSync(path.join(runnerTemp, 'perf-gate.json'), 'utf8')).source, 'head');
      assert.doesNotMatch(pushRes.stderr, /trusted origin\/main judge/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
