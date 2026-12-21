// tools/e2e/run.sh builds app/dist (npm --prefix app run build) once, before the E2E starts, and only when app/dist/index.html is missing.
// Each case copies run.sh into a temporary repository (.tmp-*) with a fake npm first on PATH and a fake E2E body (run.mjs); the call log shows the order.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUN_SH = path.join(repoRoot, 'tools/e2e/run.sh');

const FAKE_NPM = String.raw`#!/usr/bin/env bash
echo "npm $*" >> "$E2E_LOG"
echo "BUILD-STDOUT"
case "$FAKE_BUILD" in
  ok) mkdir -p app/dist && echo '<!doctype html>' > app/dist/index.html ;;
  noindex) ;;
  fail) echo "BUILD-FAILED" >&2; exit 7 ;;
esac
`;

const FAKE_RUN_MJS = String.raw`import fs from 'node:fs';
fs.appendFileSync(process.env.E2E_LOG, 'e2e ' + process.argv.slice(2).join(' ') + '\n');
process.stdout.write('{"ok":true}\n');
`;

function makeFixture(t, { playwright = true, dist = false } = {}) {
  const root = fs.mkdtempSync(path.join(repoRoot, '.tmp-run-sh-autobuild-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tools/e2e'), { recursive: true });
  fs.copyFileSync(RUN_SH, path.join(root, 'tools/e2e/run.sh'));
  fs.writeFileSync(path.join(root, 'tools/e2e/run.mjs'), FAKE_RUN_MJS);
  if (playwright) fs.mkdirSync(path.join(root, 'tools/e2e/node_modules/playwright'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app/node_modules/wrangler'), { recursive: true });
  if (dist) {
    fs.mkdirSync(path.join(root, 'app/dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app/dist/index.html'), '<!doctype html>\n');
  }
  fs.mkdirSync(path.join(root, 'bin'));
  const npm = path.join(root, 'bin/npm');
  fs.writeFileSync(npm, FAKE_NPM);
  fs.chmodSync(npm, 0o755);
  return root;
}

function runRunSh(root, { build = 'ok', args = ['--scenarios', 'smoke'] } = {}) {
  const log = path.join(root, 'calls.log');
  const result = spawnSync('bash', [path.join(root, 'tools/e2e/run.sh'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
      E2E_LOG: log,
      FAKE_BUILD: build,
    },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...result, calls };
}

test('app/dist missing: the build runs once, before the E2E starts; its log goes to stderr, not to the JSON stdout', (t) => {
  const root = makeFixture(t);
  const r = runRunSh(root, { build: 'ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, ['npm --prefix app run build', 'e2e --scenarios smoke']);
  assert.equal(r.stdout, '{"ok":true}\n');
  assert.match(r.stderr, /BUILD-STDOUT/);
});

test('app/dist/index.html present: the build does not run', (t) => {
  const root = makeFixture(t, { dist: true });
  const r = runRunSh(root, { build: 'ok' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, ['e2e --scenarios smoke']);
});

test('tools/e2e/node_modules/playwright missing: exit 2 before any build, and the E2E does not start', (t) => {
  const root = makeFixture(t, { playwright: false });
  const r = runRunSh(root, { build: 'ok' });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(r.calls, []);
  assert.match(r.stderr, /run\.sh: missing .*node_modules[/\\]playwright/);
});

test('the build fails: its exit code stops the run, and the E2E does not start', (t) => {
  const root = makeFixture(t);
  const r = runRunSh(root, { build: 'fail' });
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual(r.calls, ['npm --prefix app run build']);
  assert.match(r.stderr, /BUILD-FAILED/);
});

test('the build succeeds but app/dist/index.html is still missing: exit 2, and the E2E does not start', (t) => {
  const root = makeFixture(t);
  const r = runRunSh(root, { build: 'noindex' });
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(r.calls, ['npm --prefix app run build']);
  assert.match(r.stderr, /run\.sh: missing .*app[/\\]dist[/\\]index\.html after the build/);
});
