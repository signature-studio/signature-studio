// spec/boot-verify-tools.test.mjs : the verify-kit and boot-check tools (A-23, T-10). The verify-kit uses the one CDP helper of tools/boot-check/cdp.mjs (no second copy), and that
// helper gives up when Chrome exits or does not answer (no fixed-count loop that hangs); the verify-kit scripts and the boot-check runners exit 1 on a failure, never 0;
// verify-bundle.sh runs with set -euo pipefail; the unit tests of the lazy tree, the zip reader and the plugin Worker do not skip on a machine without the local files.
// No real Chrome is started: the CDP cases run tools/boot-check/cdp.mjs with a fake google-chrome on PATH that exits at once. The runtime counterpart of the verify-kit
// predicates is spec/verify-kit.test.mjs; this file pins the source-level rules that are cheap to read.
// The stdoutFile and devShm options of the old verify-kit helper are not merged into tools/boot-check/cdp.mjs: no caller passed them (see the last describe block).
// tools/boot-check/ is a locked gating prefix (tools/harness/constants.mjs LOCKED_GATING_PREFIXES): an agent/issue-* branch cannot edit those files, so the rules below
// are the ones that landed through the harness PR (#2149, 4619170c).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LOCKED_GATING_PREFIXES, isLockedGatingPath } from '../tools/harness/constants.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** a temporary directory inside the repository (AGENTS.md: .tmp-*), removed by the caller */
function tmpDir() {
  return fs.mkdtempSync(path.join(ROOT, '.tmp-boot-verify-'));
}

/** every file under a directory (recursive) */
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}

/** a fake google-chrome that prints one line on stderr and exits with status 3; returns the directory to put first on PATH */
function fakeChrome(dir) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const file = path.join(bin, 'google-chrome');
  fs.writeFileSync(file, '#!/bin/sh\necho "fake chrome: no display" >&2\nexit 3\n');
  fs.chmodSync(file, 0o755);
  return bin;
}

/** runs launchChrome from tools/boot-check/cdp.mjs in a child process whose PATH finds the fake google-chrome first */
function launchWithFake(dir, bin) {
  const script = `import { launchChrome } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'tools/boot-check/cdp.mjs')).href)};
const t0 = Date.now();
try { await launchChrome({ profile: ${JSON.stringify(path.join(dir, 'profile'))} }); console.log('started'); process.exitCode = 0; }
catch (e) { console.log('ERR ' + e.message.split('\\n')[0] + ' ' + (Date.now() - t0)); process.exitCode = 4; }`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    encoding: 'utf8',
    timeout: 30000,
  });
}

describe('verify-kit CDP helper is the one in tools/boot-check/cdp.mjs (A-23)', () => {
  it('a browser that exits at once fails the launch within seconds, with its message (no fixed-count loop)', () => {
    const dir = tmpDir();
    try {
      const r = launchWithFake(dir, fakeChrome(dir));
      assert.equal(r.status, 4, r.stderr);
      const m = /^ERR Chrome did not start: (.*) (\d+)$/m.exec(r.stdout);
      assert.ok(m, r.stdout);
      assert.ok(Number(m[2]) < 5000, `the launch took ${m[2]} ms: the exit of the browser is not watched`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the wait has a per-probe timeout, the exit watch and a 60 s limit (tools/boot-check/cdp.mjs)', () => {
    const src = read('tools/boot-check/cdp.mjs');
    assert.match(src, /export const LAUNCH_TIMEOUT_MS = 60000;/);
    assert.match(src, /export const REQUEST_TIMEOUT_MS = 2000;/);
    assert.match(src, /AbortSignal\.timeout\(Math\.min\(requestTimeoutMs, remaining\)\)/);
    assert.match(src, /proc\.exitCode === null/);
    assert.match(src, /const deadline = Date\.now\(\) \+ launchTimeoutMs;/);
    assert.doesNotMatch(src, /for \(let i = 0; i < 100/);
  });

  it('tools/verify-kit/lib/cdp.mjs is deleted and no file under tools/verify-kit imports a second copy of the helper', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'tools/verify-kit/lib/cdp.mjs')), false);
    const second = /from\s+['"](?:\.{1,2}\/)*(?:lib\/)?cdp\.mjs['"]/;
    const offenders = walk(path.join(ROOT, 'tools/verify-kit'))
      .filter((f) => /\.mjs$/.test(f) && second.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    assert.deepEqual(offenders, []);
  });

  it('every import of the CDP helper under tools/verify-kit resolves to tools/boot-check/cdp.mjs', () => {
    const target = path.join(ROOT, 'tools/boot-check/cdp.mjs');
    const importers = [];
    for (const f of walk(path.join(ROOT, 'tools/verify-kit')).filter((x) => /\.mjs$/.test(x))) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/from\s+['"]([^'"]*cdp\.mjs)['"]/g)) {
        importers.push(path.relative(ROOT, f));
        assert.equal(path.resolve(path.dirname(f), m[1]), target, `${path.relative(ROOT, f)} imports ${m[1]}`);
      }
    }
    assert.deepEqual(importers.sort(), ['tools/verify-kit/lib/browser.mjs', 'tools/verify-kit/serve-once.mjs']);
  });
});

describe('verify-kit: fail-closed exit codes', () => {
  it('verify-bundle.sh runs with set -euo pipefail before its first command, and its syntax is valid', () => {
    const src = read('tools/verify-kit/verify-bundle.sh');
    const at = src.indexOf('set -euo pipefail');
    assert.ok(at >= 0, 'set -euo pipefail is missing');
    assert.ok(at < src.indexOf('. "$(dirname'), 'set -euo pipefail must come before env.sh is sourced');
    const r = spawnSync('bash', ['-n', path.join(ROOT, 'tools/verify-kit/verify-bundle.sh')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });

  it('run() in the scenes batch keeps the exit status of each sdrive-a1 run in rc, logs a failure and records it in fail_rc, so the batch goes on', () => {
    const src = read('tools/verify-kit/verify-bundle.sh');
    assert.match(src, /^\s*fail_rc=0$/m);
    assert.match(
      src,
      /node \$K\/tools\/sdrive-a1\.mjs .*> \$d\.log 2>&1 \|\| rc=\$\?; if \[ "\$rc" -ne 0 \]; then log "scenes \$b \$1 \$\{2:-\} FAILED \(rc \$rc\)"; fail_rc=\$rc; fi; \}/,
    );
  });

  it('the scenes mode exits with the failed run status (fail_rc), so a failed batch is never reported as a pass', () => {
    assert.match(read('tools/verify-kit/verify-bundle.sh'), /^\s*\[ "\$fail_rc" -eq 0 \] \|\| exit "\$fail_rc"/m);
  });

  it('entry-check.mjs exits 1 unless entryCheckOk holds (engine-idle, no error, no STAND-IN, no exception) and the browser closes', () => {
    const src = read('tools/verify-kit/tools/entry-check.mjs');
    assert.match(src, /if \(f\.state !== 'engine-idle'\) return false;/);
    assert.match(src, /if \(f\.standinText === true\) return false;/);
    assert.match(src, /const ok = entryCheckOk\(res\);/);
    assert.match(src, /process\.exit\(ok && !closeErr \? 0 : 1\);/);
    assert.doesNotMatch(src, /^process\.exit\(0\);/m);
  });

  it('warm-check.mjs exits 1 on an exception, a missing iteration, or a load that is not engine-idle with a first idle time', () => {
    const src = read('tools/verify-kit/tools/warm-check.mjs');
    assert.match(
      src,
      /const ok = !res\.exception && res\.loads\.length === N && res\.loads\.every\(\(l\) => l\.state === 'engine-idle' && typeof l\.firstIdleMs === 'number'\);/,
    );
    assert.match(src, /process\.exit\(ok && !closeErr \? 0 : 1\);/);
  });

  for (const f of [
    'tools/verify-kit/tools/sdrive-a1.mjs',
    'tools/verify-kit/tools/sdriveg2-lat.mjs',
    'tools/verify-kit/tools/sdriveg2-lat-A.mjs',
    'tools/verify-kit/tools/sdriveg2-lat-tp.mjs',
    'tools/verify-kit/tools/sdriveg2-export.mjs',
  ]) {
    it(`${path.basename(f)} exits 1 unless every scenario row is ok (allOk), and an exception clears allOk`, () => {
      const src = read(f);
      assert.match(src, /allOk = report\.length > 0 && report\.every\(\(x\) => x\.ok === true\);/);
      assert.match(src, /process\.exit\(allOk \? 0 : 1\);/);
      assert.match(src, /catch \(e\) \{\n  allOk = false;/);
      assert.doesNotMatch(src, /^process\.exit\(0\);/m);
    });
  }
});

describe('the unit tests of the local files run on every machine (no skipIf on a host path)', () => {
  for (const f of [
    'app/test/unit/lazy-tree.test.ts',
    'app/test/unit/files-zip-read.test.ts',
    'app/test/unit/plugins-ott.test.ts',
  ]) {
    it(`${path.basename(f)} has no skipIf and no reference to a developer's local path`, () => {
      const src = read(f);
      assert.doesNotMatch(src, /skipIf/);
      assert.doesNotMatch(src, /opt1-wine|ダウンロード|out-mt1|MT1_OTT_DIR|homedir/);
    });
  }
});

describe('tools/boot-check/*: one verdict rule on every runner, and the helper options that no caller uses', () => {
  const bootCheckFiles = [
    'tools/boot-check/cdp.mjs',
    'tools/boot-check/boot.mjs',
    'tools/boot-check/warm.mjs',
    'tools/boot-check/perf-check.mjs',
  ];

  it('tools/boot-check/ stays a locked prefix, so an agent/issue-* branch cannot edit those four files (diff-review Rule 6, run with --strict by the worker judge)', () => {
    assert.ok(LOCKED_GATING_PREFIXES.includes('tools/boot-check/'));
    for (const f of bootCheckFiles) assert.equal(isLockedGatingPath(f), true, f);
    const review = read('tools/harness/diff-review.mjs');
    assert.match(review, /rule: 'no-self-grading-guard-edit'/);
    assert.match(review, /agentBranch \|\| \(touchesProduct && !allowsGateEdit\)/);
    const workerJudge = read('tools/harness/run-worker-judge.sh');
    assert.match(workerJudge, /--strict/);
  });

  it('no caller under tools/verify-kit or tools/boot-check passes the helper options stdoutFile/devShm (the old verify-kit helper took them; nothing used them), so leaving them out is behaviour-preserving', () => {
    const callers = [
      ...walk(path.join(ROOT, 'tools/verify-kit')).filter((f) => /\.mjs$/.test(f)),
      ...walk(path.join(ROOT, 'tools/boot-check')).filter((f) => /\.mjs$/.test(f) && path.basename(f) !== 'cdp.mjs'),
    ];
    assert.ok(callers.length > 20, `only ${callers.length} caller files found`);
    for (const f of callers) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\b(?:stdoutFile|devShm)\b/, path.relative(ROOT, f));
  });

  it('boot.mjs, warm.mjs and perf-check.mjs take their verdict from bootError (engine-idle, no STAND-IN; perf-check also a 2xx beacon) and exit 1 on error', () => {
    const boot = read('tools/boot-check/boot.mjs');
    assert.match(boot, /out\.error = bootError\(out, stopped, WAIT_LIMIT_MS\);/);
    assert.match(boot, /process\.exitCode = out\.error \? 1 : 0;/);
    const warm = read('tools/boot-check/warm.mjs');
    assert.match(warm, /import \{ bootError \} from '\.\/boot\.mjs';/);
    assert.match(warm, /out\.error = bootError\(out, stopped, WAIT_LIMIT_MS\);/);
    assert.match(warm, /process\.exitCode = ok \? 0 : 1;/);
    const perf = read('tools/boot-check/perf-check.mjs');
    assert.match(perf, /out\.error = perfCheckError\(out, stopped\);/);
    assert.match(perf, /out\.beacon\.last\.status < 200 \|\| out\.beacon\.last\.status >= 300/);
    assert.match(perf, /process\.exitCode = out\.error \? 1 : 0;/);
  });

  it('bootError and perfCheckError reject a run that is not engine-idle, shows STAND-IN, or whose beacon is not 2xx', async () => {
    const { bootError } = await import('../tools/boot-check/boot.mjs');
    const { perfCheckError } = await import('../tools/boot-check/perf-check.mjs');
    const ok = { state: 'engine-idle', timelineIdle: 1234, standIn: false };
    assert.equal(bootError(ok, true), null);
    assert.match(bootError({ ...ok, state: 'running' }, true), /expected engine-idle/);
    assert.match(bootError({ ...ok, state: 'error' }, true), /expected engine-idle/);
    assert.match(bootError({ ...ok, standIn: true }, true), /STAND-IN/);
    assert.equal(perfCheckError({ ...ok, beacon: { last: { status: 204 } } }, true), null);
    assert.match(perfCheckError({ ...ok, beacon: { last: { status: 500 } } }, true), /beacon HTTP status 500/);
    assert.match(perfCheckError({ ...ok, beacon: { last: { status: 404 } } }, true), /beacon HTTP status 404/);
  });

  it('the CI boot gate that verify-engine-bundle.sh runs already requires engine-idle and no STAND-IN (composeBoot)', () => {
    const src = read('tools/boot-check/boot-bundle.mjs');
    assert.match(src, /w\.state !== 'engine-idle'/);
    assert.match(src, /w\.standIn === true/);
    assert.match(src, /cold\.state !== 'engine-idle'/);
    assert.match(src, /cold\.standIn === true/);
  });
});
