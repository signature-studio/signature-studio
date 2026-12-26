// spec/harness/bundle-cache-key.test.mjs
// Behavioral tests for tools/harness/bundle-cache-key.sh (HRN-14 single-source deterministic cache key).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './_isolated-home.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(REPO, 'tools', 'harness', 'bundle-cache-key.sh');

function runKey(args, extraEnv = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: isolatedEnv(extraEnv),
  });
}

test('bundle-cache-key.sh: deterministic, reacts to engine/harness inputs, ignores build outputs & unrelated files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-bundle-key-'));
  try {
    fs.mkdirSync(path.join(tmp, 'lift/crates/ss-build/src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'lift/target/debug'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'ci'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tools/harness'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });

    fs.writeFileSync(path.join(tmp, 'lift/crates/ss-build/src/lib.rs'), 'pub fn f() -> u32 { 1 }\n');
    fs.writeFileSync(path.join(tmp, 'ci/artifacts.lock'), 'k\t1\t0000\te\n');
    fs.writeFileSync(path.join(tmp, 'tools/harness/run-engine-pre.sh'), '#!/usr/bin/env bash\necho ok\n');
    fs.writeFileSync(path.join(tmp, 'lift/target/debug/scratch.bin'), 'ignored-1');
    fs.writeFileSync(path.join(tmp, 'docs/notes.md'), 'unrelated-1');

    const r1 = runKey(['--root', tmp]);
    assert.equal(r1.status, 0, r1.stderr);
    const k1 = r1.stdout.trim();
    assert.match(k1, /^engine-bundle-[0-9a-f]{64}$/);

    // Identical rerun & modifying ignored build outputs / unrelated docs produces identical digest
    fs.writeFileSync(path.join(tmp, 'lift/target/debug/scratch.bin'), 'ignored-2');
    fs.writeFileSync(path.join(tmp, 'docs/notes.md'), 'unrelated-2');
    const r2 = runKey(['--root', tmp]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout.trim(), k1);

    // --pr and --prefix swap prefix without changing digest
    const rPr = runKey(['--pr', '--root', tmp]);
    assert.equal(rPr.status, 0, rPr.stderr);
    assert.equal(rPr.stdout.trim(), k1.replace(/^engine-bundle-/, 'engine-bundle-pr-'));

    // --github-output appends KEY=VALUE to GITHUB_OUTPUT
    const ghOut = path.join(tmp, 'gh_out');
    fs.writeFileSync(ghOut, '');
    const rOut = runKey(['--prefix', 'custom-', '--root', tmp, '--github-output', 'cache_key'], {
      GITHUB_OUTPUT: ghOut,
    });
    assert.equal(rOut.status, 0, rOut.stderr);
    assert.equal(fs.readFileSync(ghOut, 'utf8').trim(), `cache_key=${rOut.stdout.trim()}`);

    // Modifying an engine source changes the key
    fs.writeFileSync(path.join(tmp, 'lift/crates/ss-build/src/lib.rs'), 'pub fn f() -> u32 { 2 }\n');
    const r3 = runKey(['--root', tmp]);
    assert.equal(r3.status, 0, r3.stderr);
    assert.notEqual(r3.stdout.trim(), k1);

    // Modifying an engine harness script changes the key
    fs.writeFileSync(path.join(tmp, 'tools/harness/run-engine-pre.sh'), '#!/usr/bin/env bash\necho ok2\n');
    const r4 = runKey(['--root', tmp]);
    assert.equal(r4.status, 0, r4.stderr);
    assert.notEqual(r4.stdout.trim(), r3.stdout.trim());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bundle-cache-key.sh: fails closed on empty/missing root or invalid CLI flag', () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-bundle-empty-'));
  try {
    assert.equal(runKey(['--root', emptyDir]).status, 1);
    assert.equal(runKey(['--root', path.join(emptyDir, 'missing')]).status, 1);
    assert.equal(runKey(['--unknown-flag']).status, 2);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
