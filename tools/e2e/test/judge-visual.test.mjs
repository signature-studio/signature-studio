// Wave 37b unit tests (CODEBASE_AUDIT.md T-05 & T-08):
// - T-05: servedHeadersMatch & accessGate fail-closed enforcement (served.mjs, plan.mjs, judge.jq),
//   coverage.mjs passing() error/stop/DPR rejection, and judge-coverage.jq unknownCovers == 0 gate.
// - T-08: visual.mjs fail-closed missing/recorded goldens, contrast >= 20 edge threshold,
//   and strict whole-picture + boundary-safe black-tile reporting.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CSP, ISOLATION_HEADERS, PRIVACY_HEADERS } from '../../../app/shared/headers.ts';
import { BR_CACHE, RAW_CACHE, bundleObjects, inProcessDelivery } from '../lib/delivery.mjs';
import { probeServed } from '../lib/served.mjs';
import { formatFailureDiagnostics, rowPasses, scenarioPasses } from '../lib/plan.mjs';
import { AREAS } from '../lib/scenario.mjs';
import { computeCoverage, passing, readFeatures } from '../coverage.mjs';
import {
  EDGE_MIN_CONTRAST,
  GOLDEN_KINDS,
  GOLDEN_OK,
  analyzeBlackTiles,
  cellsOf,
  edgeReadings,
  goldenPasses,
  judgeGolden,
  recordGoldensFromRuns,
  sideReading,
} from '../lib/visual.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const JUDGE = path.join(here, '..', 'judge.jq');
const JUDGE_COV = path.join(here, '..', 'judge-coverage.jq');
const hasJq = spawnSync('jq', ['--version']).status === 0;

function makePic(w, h, rgb) {
  const stride = w * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = rgb(x, y);
      const i = y * stride + 4 * x;
      bytes[i] = r;
      bytes[i + 1] = g;
      bytes[i + 2] = b;
      bytes[i + 3] = 255;
    }
  }
  return { w, h, stride, bytes };
}

function makeServedFixture(dir) {
  const rawDir = path.join(dir, 'raw');
  const brDir = path.join(dir, 'br');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(brDir, { recursive: true });
  const bundle = 'ss-Oz';
  const brFile = 'engine.a1b2c3d4.wasm';
  const wasmBody = Buffer.from('synthetic-wasm-bytes\n'.repeat(64));
  const brBytes = zlib.brotliCompressSync(wasmBody);
  fs.writeFileSync(path.join(brDir, brFile), brBytes);
  const manifest = {
    schema: 1,
    bundle: { name: bundle, version: 'test' },
    engine: {
      kind: 'signature-studio-v1',
      wasm: { url: `/assets/${bundle}/${brFile}`, size: wasmBody.length, sha256: '0'.repeat(64), compression: 'br', encodedSize: brBytes.length },
      args: ['/data/engine.dll'],
      env: {},
      options: { root: '/data', hostFilesAbi: 'crucible-wasm-v1' },
    },
    seedPack: { url: `/assets/${bundle}/${brFile}`, size: wasmBody.length, sha256: '0'.repeat(64), compression: 'br', encodedSize: brBytes.length, format: 'ssseedp1' },
    dllPack: { url: `/assets/${bundle}/${brFile}`, size: wasmBody.length, sha256: '0'.repeat(64), compression: 'br', encodedSize: brBytes.length, format: 'sspack1' },
    lazy: [],
  };
  fs.writeFileSync(path.join(rawDir, 'manifest.json'), JSON.stringify(manifest));
  return { bundle, brFile, objects: bundleObjects(rawDir, brDir, bundle) };
}

async function withWireServer({ allowNoTokenDoc = false, allowNoTokenMani = false, omitCsp = false }, fn) {
  const baseHeaders = { ...ISOLATION_HEADERS, ...PRIVACY_HEADERS };
  const server = http.createServer((req, res) => {
    const hasToken = Boolean(req.headers['cf-access-jwt-assertion']);
    if (req.url === '/') {
      if (!hasToken && !allowNoTokenDoc) {
        res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('forbidden');
        return;
      }
      const headers = { ...baseHeaders, 'Content-Type': 'text/html; charset=utf-8' };
      if (!omitCsp) headers['Content-Security-Policy'] = CSP;
      res.writeHead(200, headers);
      res.end('<!doctype html>');
      return;
    }
    if (req.url === '/assets/manifest.json') {
      if (!hasToken && !allowNoTokenMani) {
        res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('forbidden');
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/json', 'Cache-Control': `${RAW_CACHE}, no-transform` });
      res.end('{}');
      return;
    }
    if (req.url?.startsWith('/assets/')) {
      if (!hasToken) {
        res.writeHead(403, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('forbidden');
        return;
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Type': 'application/wasm', 'Cache-Control': `${BR_CACHE}, no-transform`, 'Content-Encoding': 'gzip' });
      res.end('ok');
      return;
    }
    res.writeHead(404, baseHeaders);
    res.end('not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
}

// ---- T-05: servedHeadersMatch + accessGate (served.mjs, plan.mjs, judge.jq) -------------------------------------------

test('T-05 probeServed: requires Access 403 on wire and worker, and folds accessGate into servedHeadersMatch', async () => {
  const dir = fs.mkdtempSync(path.join(repo, '.tmp-test-served-'));
  const delivery = await inProcessDelivery();
  try {
    const { bundle, brFile, objects } = makeServedFixture(dir);
    const runProbe = (origin) =>
      probeServed({
        origin,
        token: delivery.newToken(),
        bundle,
        brFile,
        objects,
        accessEnv: delivery.accessEnv,
        manifestCacheStored: RAW_CACHE,
      });

    // 1. Healthy Access gate + valid headers -> both accessGate and servedHeadersMatch true
    await withWireServer({}, async (origin) => {
      const r = await runProbe(origin);
      assert.equal(r.accessGate, true, JSON.stringify(r.checks));
      assert.equal(r.servedHeadersMatch, true, JSON.stringify(r.checks));
      assert.equal(r.checks.length, 9);
      assert.ok(r.checks.every((c) => c.diffs.length === 0));
    });

    // 2. Fail-open document route (200 with valid headers, no token) -> BOTH accessGate and servedHeadersMatch false
    await withWireServer({ allowNoTokenDoc: true }, async (origin) => {
      const r = await runProbe(origin);
      assert.equal(r.accessGate, false);
      assert.equal(r.servedHeadersMatch, false);
      const gateCheck = r.checks.find((c) => c.reading === 'wire-no-token' && c.path === '/');
      assert.ok(gateCheck);
      assert.equal(gateCheck.status, 200);
      assert.match(gateCheck.diffs.join('; '), /status 200 \(want 403\)/);
    });

    // 3. Fail-open manifest route (200 without token while / returns 403) -> BOTH accessGate and servedHeadersMatch false
    await withWireServer({ allowNoTokenMani: true }, async (origin) => {
      const r = await runProbe(origin);
      assert.equal(r.accessGate, false);
      assert.equal(r.servedHeadersMatch, false);
      const gateCheck = r.checks.find((c) => c.reading === 'wire-no-token' && c.path === '/assets/manifest.json');
      assert.ok(gateCheck);
      assert.equal(gateCheck.status, 200);
      assert.match(gateCheck.diffs.join('; '), /status 200 \(want 403\)/);
    });

    // 4. Healthy Access gate but missing CSP header -> accessGate true, servedHeadersMatch false
    await withWireServer({ omitCsp: true }, async (origin) => {
      const r = await runProbe(origin);
      assert.equal(r.accessGate, true);
      assert.equal(r.servedHeadersMatch, false);
    });
  } finally {
    await delivery.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T-05 plan.mjs & judge.jq: both fail closed unless servedHeadersMatch === true AND accessGate === true', { skip: !hasJq && 'jq is not installed' }, () => {
  const sc = {
    id: 'smoke/opfs-file-open',
    name: 'opfs-file-open',
    area: 'smoke',
    ok: true,
    expectFail: null,
    expectStop: null,
    pageErrors: 0,
    consoleErrors: 0,
    stuckToasts: 0,
    failedRequests: 0,
    engineStops: 0,
    engineStuckRunning: false,
    dprOk: true,
    skipped: false,
    error: null,
    startStalls: 0,
    engineLateWriteLost: 0,
    presentFps: 30,
  };
  const makeRow = (overrides = {}) => ({
    servedHeadersMatch: true,
    accessGate: true,
    error: null,
    display: { achievedFps: 60, presentFps: 30 },
    scenarios: [sc],
    ...overrides,
  });
  const runJudge = (row) => spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(row)}\n`, encoding: 'utf8' });

  // Passing baseline
  assert.equal(rowPasses(makeRow(), 1), true);
  assert.equal(runJudge(makeRow()).status, 0);

  // accessGate false -> rejected by both
  assert.equal(rowPasses(makeRow({ accessGate: false }), 1), false);
  assert.notEqual(runJudge(makeRow({ accessGate: false })).status, 0);

  // accessGate null -> rejected by both
  assert.equal(rowPasses(makeRow({ accessGate: null }), 1), false);
  assert.notEqual(runJudge(makeRow({ accessGate: null })).status, 0);

  // accessGate omitted -> rejected by both
  const omitted = makeRow();
  delete omitted.accessGate;
  assert.equal(rowPasses(omitted, 1), false);
  assert.notEqual(runJudge(omitted).status, 0);

  // servedHeadersMatch false with accessGate true -> rejected by both
  assert.equal(rowPasses(makeRow({ servedHeadersMatch: false }), 1), false);
  assert.notEqual(runJudge(makeRow({ servedHeadersMatch: false })).status, 0);
});

test('S-03 plan.mjs & judge.jq: fail closed on stale expectFail marks (expectFail != null && ok === true) and stay 100% aligned', { skip: !hasJq && 'jq is not installed' }, () => {
  const mkScenario = (overrides = {}) => ({
    id: 'plugins/builtin-effects-fruity-balance-fruity-balance-x64',
    name: 'plugins/builtin-effects-fruity-balance-fruity-balance-x64',
    area: 'plugins',
    ok: false,
    expectFail: '#1953',
    expectStop: null,
    pageErrors: 0,
    consoleErrors: 0,
    stuckToasts: 0,
    failedRequests: 0,
    engineStops: 0,
    engineStuckRunning: false,
    dprOk: true,
    skipped: false,
    error: null,
    startStalls: 0,
    engineLateWriteLost: 0,
    presentFps: 30,
    ...overrides,
  });
  const mkRow = (scenario) => ({
    servedHeadersMatch: true,
    accessGate: true,
    error: null,
    display: { achievedFps: 60, presentFps: 30 },
    scenarios: [scenario],
  });
  const runJudge = (scenario) => spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(mkRow(scenario))}\n`, encoding: 'utf8' });

  // 1. Marked scenario that fails as expected (ok: false, clean counters) -> PASS in both
  const expectedFail = mkScenario({ ok: false, expectFail: '#1953' });
  assert.equal(scenarioPasses(expectedFail), true);
  assert.equal(rowPasses(mkRow(expectedFail), 1), true);
  assert.equal(runJudge(expectedFail).status, 0);

  // 2. Stale mark on area scenario (expectFail != null && ok === true) -> FAIL CLOSED in both
  const staleArea = mkScenario({ ok: true, expectFail: '#1953' });
  assert.equal(scenarioPasses(staleArea), false);
  assert.equal(rowPasses(mkRow(staleArea), 1), false);
  assert.match(formatFailureDiagnostics(staleArea).join('\n'), /unexpected-pass expectFail="#1953"/);
  const staleAreaRes = runJudge(staleArea);
  assert.notEqual(staleAreaRes.status, 0);
  assert.match(staleAreaRes.stderr, /stale expectFail/);

  // 3. Stale mark on allowlisted gating regression scenario (language-switch-all-7 passing ok: true) -> FAIL CLOSED in both
  const staleReg = mkScenario({
    id: 'language-switch-all-7',
    name: 'language-switch-all-7',
    area: 'regression',
    ok: true,
    expectFail: 'new',
    expectStop: null,
  });
  assert.equal(scenarioPasses(staleReg), false);
  assert.equal(rowPasses(mkRow(staleReg), 1), false);
  assert.match(formatFailureDiagnostics(staleReg).join('\n'), /unexpected-pass expectFail="new"/);
  const staleRegRes = runJudge(staleReg);
  assert.notEqual(staleRegRes.status, 0);
  assert.match(staleRegRes.stderr, /language-switch-all-7.*stale expectFail/);

  // 4. Allowlisted gating regression scenario failing as expected (ok: false) -> PASS in both
  const expectedRegFail = { ...staleReg, ok: false };
  assert.equal(scenarioPasses(expectedRegFail), true);
  assert.equal(rowPasses(mkRow(expectedRegFail), 1), true);
  assert.equal(runJudge(expectedRegFail).status, 0);

  // 5. Unmarked chord-progression-start passes when ok: true and rejects closed #1386 suppression in both
  const unmarkedR14 = mkScenario({
    id: 'chord-progression-start',
    name: 'chord-progression-start',
    area: 'regression',
    ok: true,
    expectFail: null,
  });
  assert.equal(scenarioPasses(unmarkedR14), true);
  assert.equal(runJudge(unmarkedR14).status, 0);
  const markedR14 = { ...unmarkedR14, ok: false, expectFail: '#1386' };
  assert.equal(scenarioPasses(markedR14), false);
  assert.notEqual(runJudge(markedR14).status, 0);
});

// ---- T-05: coverage.mjs passing() & judge-coverage.jq unknownCovers == 0 ----------------------------------------------

test('T-05 coverage.mjs passing(): rejects errors, browser/request errors, stops, stalls, late-write drops, bad presentFps, and DPR mismatch', () => {
  const clean = {
    id: 'page/ok',
    area: 'page',
    ok: true,
    skipped: false,
    expectFail: null,
    error: null,
    pageErrors: 0,
    consoleErrors: 0,
    failedRequests: 0,
    stuckToasts: 0,
    engineStops: 0,
    engineStuckRunning: false,
    startStalls: 0,
    engineLateWriteLost: 0,
    dprOk: true,
    presentFps: 45,
    covers: ['page/module/a'],
  };
  assert.equal(passing(clean), true);
  assert.equal(passing({ ...clean, dprOk: null }), true, 'random display dprOk: null is allowed');

  const invalidCases = [
    ['null', null],
    ['skipped', { ...clean, skipped: true }],
    ['not ok', { ...clean, ok: false }],
    ['scenario error', { ...clean, error: 'page.evaluate: Target crashed' }],
    ['pageErrors > 0', { ...clean, pageErrors: 1 }],
    ['consoleErrors > 0', { ...clean, consoleErrors: 2 }],
    ['failedRequests > 0', { ...clean, failedRequests: 1 }],
    ['stuckToasts > 0', { ...clean, stuckToasts: 1 }],
    ['engineStops > 0', { ...clean, engineStops: 1 }],
    ['engineStuckRunning', { ...clean, engineStuckRunning: true }],
    ['startStalls > 0', { ...clean, startStalls: 1 }],
    ['engineLateWriteLost > 0', { ...clean, engineLateWriteLost: 1 }],
    ['dprOk false', { ...clean, dprOk: false }],
    ['presentFps zero', { ...clean, presentFps: 0 }],
    ['presentFps negative', { ...clean, presentFps: -5 }],
  ];
  const features = [{ id: 'page/module/a', area: 'page' }];
  for (const [label, sc] of invalidCases) {
    assert.equal(passing(sc), false, `passing() must reject ${label}`);
    if (sc && typeof sc === 'object') {
      const cov = computeCoverage({ features, rows: [{ servedHeadersMatch: true, accessGate: true, error: null, scenarios: [sc] }] });
      assert.equal(cov.covered, 0, `computeCoverage must not count feature for ${label}`);
      assert.equal(cov.perArea.page.scenarios, 0, `computeCoverage must not count scenario for ${label}`);
    }
  }

  // Row-level delivery or execution failure (including null or omitted servedHeadersMatch / accessGate) must fail closed
  for (const badRow of [
    { error: 'row 4k-dpr1: boom', servedHeadersMatch: true, accessGate: true, scenarios: [clean] },
    { error: null, servedHeadersMatch: false, accessGate: true, scenarios: [clean] },
    { error: null, servedHeadersMatch: null, accessGate: true, scenarios: [clean] },
    { error: null, accessGate: true, scenarios: [clean] },
    { error: null, servedHeadersMatch: true, accessGate: false, scenarios: [clean] },
    { error: null, servedHeadersMatch: true, accessGate: null, scenarios: [clean] },
    { error: null, servedHeadersMatch: true, scenarios: [clean] },
  ]) {
    const cov = computeCoverage({ features, rows: [badRow] });
    assert.equal(cov.covered, 0);
    assert.equal(cov.perArea.page.scenarios, 0);
  }
});

test('T-05 & S-03 judge-coverage.jq: enforces unknownCovers == 0, expectFail.unexpectedPass == 0, and per-area minimums', { skip: !hasJq && 'jq is not installed' }, () => {
  const runCovJudge = (doc) => spawnSync('jq', ['-e', '-f', JUDGE_COV], { input: JSON.stringify(doc), encoding: 'utf8' });
  const base = {
    total: 2,
    covered: 2,
    unknownCovers: 0,
    expectFail: { total: 1, failed: 1, unexpectedPass: 0 },
    perArea: {
      page: { features: 2, covered: 2, ratio: 1, scenarios: 2, min: { scenarios: 1, coverage: 0.5 }, expectFail: { total: 1, failed: 1, unexpectedPass: 0 } },
      audio: { features: 0, covered: 0, ratio: 0, scenarios: 0, min: null, expectFail: { total: 0, failed: 0, unexpectedPass: 0 } },
    },
  };

  assert.equal(runCovJudge(base).status, 0, 'expectFail.failed > 0 is allowed when .min is met by unmarked passing scenarios and unexpectedPass == 0');

  // unknownCovers > 0 must fail even when every area exceeds its .min
  const withUnknown = runCovJudge({ ...base, unknownCovers: 1 });
  assert.notEqual(withUnknown.status, 0);
  assert.match(withUnknown.stderr, /unknownCovers/);

  // Missing, null, negative, or non-numeric unknownCovers must fail closed
  const omitted = { ...base };
  delete omitted.unknownCovers;
  assert.notEqual(runCovJudge(omitted).status, 0);
  assert.notEqual(runCovJudge({ ...base, unknownCovers: null }).status, 0);
  assert.notEqual(runCovJudge({ ...base, unknownCovers: -1 }).status, 0);
  assert.notEqual(runCovJudge({ ...base, unknownCovers: '0' }).status, 0);

  // S-03: stale expectFail unexpectedPass > 0 or malformed/missing expectFail burndown must fail closed
  const staleTop = runCovJudge({ ...base, expectFail: { total: 1, failed: 0, unexpectedPass: 1 } });
  assert.notEqual(staleTop.status, 0);
  assert.match(staleTop.stderr, /expectFail burndown/);
  const staleArea = runCovJudge({
    ...base,
    perArea: {
      ...base.perArea,
      page: { ...base.perArea.page, expectFail: { total: 1, failed: 0, unexpectedPass: 1 } },
    },
  });
  assert.notEqual(staleArea.status, 0);
  assert.match(staleArea.stderr, /page の expectFail burndown/);
  const missingEf = { ...base };
  delete missingEf.expectFail;
  assert.notEqual(runCovJudge(missingEf).status, 0);
  const inconsistentEf = runCovJudge({ ...base, expectFail: { total: 3, failed: 1, unexpectedPass: 0 } });
  assert.notEqual(inconsistentEf.status, 0);

  // Area below .min still fails even when unknownCovers === 0 and expectFail.unexpectedPass === 0
  const lowArea = runCovJudge({
    ...base,
    perArea: {
      ...base.perArea,
      page: { features: 2, covered: 0, ratio: 0, scenarios: 0, min: { scenarios: 1, coverage: 0.5 }, expectFail: { total: 1, failed: 1, unexpectedPass: 0 } },
    },
  });
  assert.notEqual(lowArea.status, 0);
});

test('T-05 repository invariant: every area scenario cover ID exists in tools/e2e/features/*.tsv (zero unknownCovers)', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  const ids = new Set(features.map((f) => f.id));
  const unknown = [];
  for (const area of AREAS) {
    const dir = path.join(repo, 'tools', 'e2e', 'scenarios', area);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).sort()) {
      const sc = (await import(pathToFileURL(path.join(dir, file)).href)).default;
      for (const c of sc.covers ?? []) {
        if (!ids.has(c)) unknown.push(`${area}/${file}: ${c}`);
      }
    }
  }
  assert.deepEqual(unknown, []);
});

// ---- T-08: visual.mjs fail-closed goldens, contrast >= 20, and black-tile reporting -----------------------------------

test('T-08 visual.mjs judgeGolden: fails closed on missing/recorded baselines and only writes via explicit record CLI', () => {
  assert.deepEqual([...GOLDEN_OK], ['same', 'within']);
  assert.equal(Object.isFrozen(GOLDEN_KINDS), true);
  assert.throws(() => GOLDEN_KINDS.push('bogus'), TypeError);
  assert.equal(goldenPasses({ status: 'same' }), true);
  assert.equal(goldenPasses({ status: 'within' }), true);
  assert.equal(goldenPasses({ status: 'recorded' }), false, 'recorded status must never pass');
  assert.equal(goldenPasses({ status: 'missing' }), false, 'missing status must never pass');
  assert.equal(goldenPasses({ status: 'differs' }), false);

  const dir = fs.mkdtempSync(path.join(repo, '.tmp-test-visual-golden-'));
  try {
    const rect = { x: 0, y: 0, w: 32, h: 32 };
    const picA = makePic(32, 32, () => [100, 120, 140]);
    const hashFile = path.join(dir, 'window.tsv');
    const cellsFile = path.join(dir, 'window.cells.tsv');

    // 1. judgeGolden is strictly read-only: missing baseline fails closed AND does NOT create/write golden files
    const missing = judgeGolden('window', 'sample@dpr1', picA, rect, 0.02, { goldenDir: dir });
    assert.equal(missing.kind, 'window');
    assert.equal(missing.status, 'missing');
    assert.equal(missing.golden, null);
    assert.equal(missing.diffShare, null);
    assert.equal(typeof missing.cells, 'string');
    assert.equal(goldenPasses(missing), false);
    assert.equal(fs.existsSync(hashFile), false, 'judgeGolden must not create hash TSV');
    assert.equal(fs.existsSync(cellsFile), false, 'judgeGolden must not create cells TSV');

    // 2. Explicit CLI recording entry point (`node tools/e2e/lib/visual.mjs record <run.jsonl> --golden-dir DIR`)
    const jsonlFile = path.join(dir, 'run.jsonl');
    fs.writeFileSync(jsonlFile, `${JSON.stringify({ scenarios: [{ id: 'visual/sample', results: missing }] })}\n`);
    const cli = spawnSync(process.execPath, [path.join(here, '..', 'lib', 'visual.mjs'), 'record', jsonlFile, '--golden-dir', dir], { encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /recorded 1, updated 0, skipped 0/);
    assert.equal(fs.existsSync(hashFile), true);
    assert.equal(fs.existsSync(cellsFile), true);

    // 3. Re-running judgeGolden against recorded baseline passes with 'same'
    const same = judgeGolden('window', 'sample@dpr1', picA, rect, 0.02, { goldenDir: dir });
    assert.equal(same.status, 'same');
    assert.equal(goldenPasses(same), true);

    // 4. Tiny change within 2 % cell tolerance passes with 'within'; large change fails with 'differs' (carrying cells for --overwrite)
    const picSmallDiff = makePic(32, 32, (x, y) => (x < 2 && y < 2 ? [220, 120, 140] : [100, 120, 140]));
    const within = judgeGolden('window', 'sample@dpr1', picSmallDiff, rect, 0.02, { goldenDir: dir });
    assert.equal(within.status, 'within');
    assert.equal(goldenPasses(within), true);

    const picBroken = makePic(32, 32, () => [0, 0, 0]);
    const differs = judgeGolden('window', 'sample@dpr1', picBroken, rect, 0.02, { goldenDir: dir });
    assert.equal(differs.status, 'differs');
    assert.equal(typeof differs.cells, 'string');
    assert.equal(goldenPasses(differs), false);

    // 5. recordGoldensFromRuns skips existing keys without overwrite, and updates them only with overwrite=true (ignoring invalid kinds)
    const diffLine = JSON.stringify({ scenarios: [{ id: 'visual/sample', results: differs }, { id: 'visual/bad', results: { ...differs, kind: '../escape' } }] });
    assert.deepEqual(recordGoldensFromRuns([diffLine], { goldenDir: dir, overwrite: false }), { recorded: 0, updated: 0, skipped: 1 });
    assert.equal(judgeGolden('window', 'sample@dpr1', picBroken, rect, 0.02, { goldenDir: dir }).status, 'differs');
    // CLI exits non-zero when 0 baselines are written (existing key skipped without --overwrite)
    const diffJsonl = path.join(dir, 'diff.jsonl');
    fs.writeFileSync(diffJsonl, `${diffLine}\n`);
    const cliSkip = spawnSync(process.execPath, [path.join(here, '..', 'lib', 'visual.mjs'), 'record', diffJsonl, '--golden-dir', dir], { encoding: 'utf8' });
    assert.notEqual(cliSkip.status, 0);
    assert.match(cliSkip.stderr, /0 baselines written.*skipped/);
    assert.deepEqual(recordGoldensFromRuns([diffLine], { goldenDir: dir, overwrite: true }), { recorded: 0, updated: 1, skipped: 0 });
    assert.equal(judgeGolden('window', 'sample@dpr1', picBroken, rect, 0.02, { goldenDir: dir }).status, 'same');
    // Invalid tolerances fail closed in recordGoldensFromRuns instead of silently defaulting to TOLERANCE
    for (const badTol of [null, -0.01, 1.5, '0.02']) {
      const badTolLine = JSON.stringify({ scenarios: [{ id: 'visual/badtol', results: { ...differs, tolerance: badTol } }] });
      assert.throws(() => recordGoldensFromRuns([badTolLine], { goldenDir: dir, overwrite: true }), /invalid golden tolerance/);
    }

    // 6. Missing/corrupt/negative tolerance column fails closed even when cells match (diffShare === 0)
    const picACells = cellsOf(picA, rect);
    fs.writeFileSync(cellsFile, `# key\tcells\nsample@dpr1\t${picACells}\n`);
    for (const badRow of [
      `sample@dpr1\t${'0'.repeat(64)}`,
      `sample@dpr1\t${'0'.repeat(64)}\tNaN`,
      `sample@dpr1\t${'0'.repeat(64)}\t-0.01`,
    ]) {
      fs.writeFileSync(hashFile, `# key\tsha256\ttolerance\n${badRow}\n`);
      const corruptTol = judgeGolden('window', 'sample@dpr1', picA, rect, 0.02, { goldenDir: dir });
      assert.equal(corruptTol.diffShare, 0, 'cells must match so this test isolates tolValid');
      assert.equal(corruptTol.status, 'differs');
      assert.equal(goldenPasses(corruptTol), false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T-08 visual.mjs edge contrast: enforces |contrast| >= 20 matching features/visual.tsv', () => {
  assert.equal(EDGE_MIN_CONTRAST, 20);
  assert.equal(sideReading([50, 50, 50, 50, 50, 50, 69, 69, 69, 69, 69, 69]).sharp, false);
  assert.equal(sideReading([69, 69, 69, 69, 69, 69, 50, 50, 50, 50, 50, 50]).sharp, false);
  assert.equal(sideReading([50, 50, 50, 50, 50, 50, 70, 70, 70, 70, 70, 70]).sharp, true);
  assert.equal(sideReading([70, 70, 70, 70, 70, 70, 50, 50, 50, 50, 50, 50]).sharp, true);

  const rect = { x: 20, y: 20, w: 60, h: 60 };
  const lowContrast = makePic(100, 100, (x, y) => {
    const inside = x >= 20 && x < 80 && y >= 20 && y < 80;
    const v = inside ? 65 : 50;
    return [v, v, v];
  });
  assert.equal(edgeReadings(lowContrast, rect).sharp, false);

  const goodContrast = makePic(100, 100, (x, y) => {
    const inside = x >= 20 && x < 80 && y >= 20 && y < 80;
    const v = inside ? 75 : 50;
    return [v, v, v];
  });
  assert.equal(edgeReadings(goodContrast, rect).sharp, true);
});

const VISUAL_EDGE_BASELINE_UNMARKED = Object.freeze([
  'window-right-click-channel-rack-edge.mjs',
  'window-right-click-mixer-edge.mjs',
  'window-tedgebrowser-edge.mjs',
]);
const VISUAL_EDGE_BASELINE_NEW = Object.freeze([
  'dpr-1-25-edge.mjs',
  'dpr-1-5-edge.mjs',
  'dpr-1-75-edge.mjs',
  'dpr-1-edge.mjs',
  'dpr-2-5-edge.mjs',
  'dpr-2-edge.mjs',
  'dpr-3-edge.mjs',
  'dpr-random-1-edge.mjs',
  'dpr-random-2-edge.mjs',
  'language-de-edge.mjs',
  'language-es-edge.mjs',
  'language-fr-edge.mjs',
  'language-ja-edge.mjs',
  'language-ko-edge.mjs',
  'language-vi-edge.mjs',
  'language-zh-edge.mjs',
  'theme-ash-edge.mjs',
  'theme-dark-edge.mjs',
  'theme-dark-orange-edge.mjs',
  'theme-dedzii-edge.mjs',
  'theme-dedzii-light-edge.mjs',
  'theme-light-cherry-edge.mjs',
  'theme-light-pear-edge.mjs',
  'theme-light-tangerine-edge.mjs',
  'theme-ppriime-dark-edge.mjs',
  'theme-ppriime-light-edge.mjs',
  'theme-sytrus-edge.mjs',
  'theme-ultra-green-edge.mjs',
  'window-right-click-playlist-edge.mjs',
  'window-tmidiform-2-edge.mjs',
  'window-tmidiform-edge.mjs',
  'window-tpluglistform-2-edge.mjs',
  'window-tpluglistform-edge.mjs',
]);
const VISUAL_EDGE_ALLOWED_MARKS = new Map([
  ...VISUAL_EDGE_BASELINE_UNMARKED.map((file) => [file, null]),
  ...VISUAL_EDGE_BASELINE_NEW.map((file) => [file, 'new']),
  ['theme-veela-edge.mjs', '#2074'],
]);

function assertVisualEdgeInventory(entries) {
  const byFile = new Map(entries);
  assert.equal(byFile.size, entries.length, 'visual edge scenario filenames must be unique');
  for (const file of VISUAL_EDGE_ALLOWED_MARKS.keys()) {
    assert.ok(byFile.has(file), `baseline visual edge scenario missing: ${file}`);
  }
  let markedNew = 0;
  let markedTracked = 0;
  for (const [file, mark] of entries) {
    const allowed = VISUAL_EDGE_ALLOWED_MARKS.has(file) ? VISUAL_EDGE_ALLOWED_MARKS.get(file) : null;
    if (allowed === null) {
      assert.equal(
        mark,
        null,
        `${file}: must remain unmarked (got ${JSON.stringify(mark)})`,
      );
      continue;
    }
    assert.ok(
      mark === null || mark === allowed,
      `${file}: expectFail may only keep ${JSON.stringify(allowed)} or be removed (null), got ${JSON.stringify(mark)}`,
    );
    if (mark === 'new') markedNew++;
    else if (mark !== null) markedTracked++;
  }
  return { markedNew, markedTracked, unmarked: entries.length - markedNew - markedTracked };
}

/** Counts top-level arguments for every direct `edgeReadings(...)` call (skips comments/strings; handles multi-line & nested calls). */
function findEdgeReadingsArgCounts(src) {
  const counts = [];
  const isIdent = (ch) => ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i++;
        i++;
      }
      continue;
    }
    if (src.startsWith('edgeReadings', i) && !isIdent(src[i - 1]) && !isIdent(src[i + 12])) {
      let j = i + 12;
      while (j < src.length && /\s/.test(src[j])) j++;
      if (src[j] !== '(') continue;
      j++;
      let depth = 1;
      let args = 0;
      let hasToken = false;
      while (j < src.length && depth > 0) {
        const c = src[j];
        const n = src[j + 1];
        if (c === '/' && n === '/') {
          while (j < src.length && src[j] !== '\n') j++;
          continue;
        }
        if (c === '/' && n === '*') {
          j += 2;
          while (j < src.length && !(src[j] === '*' && src[j + 1] === '/')) j++;
          j += 2;
          continue;
        }
        if (c === '\'' || c === '"' || c === '`') {
          hasToken = true;
          const q = c;
          j++;
          while (j < src.length && src[j] !== q) {
            if (src[j] === '\\') j++;
            j++;
          }
          j++;
          continue;
        }
        if (c === '(' || c === '[' || c === '{') {
          hasToken = true;
          depth++;
        } else if (c === ')' || c === ']' || c === '}') {
          depth--;
          if (depth === 0) {
            if (hasToken) args++;
            break;
          }
        } else if (c === ',' && depth === 1) {
          args++;
          hasToken = false;
        } else if (!/\s/.test(c)) {
          hasToken = true;
        }
        j++;
      }
      counts.push(args);
      i = j;
    }
  }
  return counts;
}

test('T-08 visual edge inventory: locks per-file allowed marks (remove-only burndown, new files unmarked) and wires beforePic', async () => {
  assert.equal(VISUAL_EDGE_ALLOWED_MARKS.size, 37);
  const dir = path.join(repo, 'tools', 'e2e', 'scenarios', 'visual');
  // Scope: the 37 gated `*-edge.mjs` scenarios (diagnostic `*-probe.mjs` files with `covers: []` intentionally inspect raw single-picture profiles).
  const edgeFiles = fs.readdirSync(dir)
    .filter((f) => f.endsWith('-edge.mjs') && f !== 'cursor-window-edge.mjs')
    .sort();
  const entries = [];
  for (const file of edgeFiles) {
    const filePath = path.join(dir, file);
    const src = fs.readFileSync(filePath, 'utf8');
    for (const argCount of findEdgeReadingsArgCounts(src)) {
      assert.ok(
        argCount >= 3,
        `${file}: direct edgeReadings() calls must pass beforePic (3rd arg), got ${argCount} args`,
      );
    }
    const sc = (await import(pathToFileURL(filePath).href)).default;
    entries.push([file, sc.expectFail ?? null]);
  }
  const summary = assertVisualEdgeInventory(entries);
  assert.ok(summary.unmarked >= VISUAL_EDGE_BASELINE_UNMARKED.length);

  // Parser check: multi-line, nested-call, and commented edgeReadings() invocations are handled accurately
  assert.deepEqual(
    findEdgeReadingsArgCounts('// edgeReadings(pic, rect)\nedgeReadings(\n  await picture(guest),\n  rectOf(w),\n)'),
    [2],
  );
  assert.deepEqual(findEdgeReadingsArgCounts('edgeReadings(\n  await picture(guest),\n  rectOf(w),\n  before,\n)'), [3]);

  // Monotonic burndown: removing baseline 'new' marks and/or clearing #2074 passes
  const burnedDown = entries.map(([file, mark]) =>
    file === 'dpr-1-edge.mjs' || file === 'theme-veela-edge.mjs' ? [file, null] : [file, mark],
  );
  const burnedSummary = assertVisualEdgeInventory(burnedDown);
  assert.equal(burnedSummary.markedNew, summary.markedNew - 1);
  assert.equal(burnedSummary.markedTracked, 0);

  // Adding a new unmarked edge scenario passes; adding any mark on a new scenario fails closed
  assertVisualEdgeInventory([...entries, ['window-extra-edge.mjs', null]]);
  assert.throws(
    () => assertVisualEdgeInventory([...entries, ['window-extra-edge.mjs', 'new']]),
    /must remain unmarked/,
  );
  assert.throws(
    () => assertVisualEdgeInventory([...entries, ['window-extra-edge.mjs', '#9999']]),
    /must remain unmarked/,
  );

  // Regression guard 1: re-marking any baseline unmarked scenario fails closed
  for (const baselineFile of VISUAL_EDGE_BASELINE_UNMARKED) {
    const regressed = burnedDown.map(([file, mark]) => (file === baselineFile ? [file, 'new'] : [file, mark]));
    assert.throws(() => assertVisualEdgeInventory(regressed), /must remain unmarked/);
  }

  // Regression guard 2: swapping a baseline 'new' mark to an arbitrary issue '#2521' or downgrading #2074 fails closed
  const swappedToIssue = entries.map(([file, mark]) => (file === 'dpr-1-edge.mjs' ? [file, '#2521'] : [file, mark]));
  assert.throws(() => assertVisualEdgeInventory(swappedToIssue), /may only keep "new" or be removed/);
  const veelaDowngraded = entries.map(([file, mark]) => (file === 'theme-veela-edge.mjs' ? [file, 'new'] : [file, mark]));
  assert.throws(() => assertVisualEdgeInventory(veelaDowngraded), /may only keep "#2074" or be removed/);
  const veelaSwapped = entries.map(([file, mark]) => (file === 'theme-veela-edge.mjs' ? [file, '#9999'] : [file, mark]));
  assert.throws(() => assertVisualEdgeInventory(veelaSwapped), /may only keep "#2074" or be removed/);

  // Regression guard 3: deleting any baseline visual edge scenario fails closed
  assert.throws(() => assertVisualEdgeInventory(entries.slice(1)), /baseline visual edge scenario missing/);
});

test('T-08 visual.mjs analyzeBlackTiles: enforces strict containment for inBrowser and reports canonical non-aliased fields', () => {
  // 128 x 128 picture = 4 tiles of 64 x 64: (0,0), (64,0), (0,64), (64,64)
  const clean = makePic(128, 128, () => [16, 20, 24]);
  const rClean = analyzeBlackTiles(clean, { x: 0, y: 0, w: 64, h: 64 });
  assert.equal('black' in rClean, false, 'no L-103/L-108 duplicate alias key');
  assert.equal('bbox' in rClean, false, 'no L-103/L-108 duplicate alias key');
  assert.equal(rClean.outsideBrowser, 0);
  assert.equal(rClean.inBrowser, 0);
  assert.equal(rClean.totalBlack, 0);
  assert.equal(rClean.totalTiles, 4);
  assert.equal(rClean.blackShare, 0);
  assert.equal(rClean.outsideShare, 0);
  assert.equal(rClean.outsideBbox, null);
  assert.equal(rClean.allBbox, null);
  assert.equal(rClean.inBrowserBbox, null);

  // Tile (0,0)-(64,64) strictly inside Browser panel: counted in inBrowser & totalBlack, not outsideBrowser (#1533)
  const insideOnly = makePic(128, 128, (x, y) => (x < 64 && y < 64 ? [0, 0, 0] : [20, 20, 20]));
  const rInside = analyzeBlackTiles(insideOnly, { x: 0, y: 0, w: 64, h: 64 });
  assert.equal(rInside.outsideBrowser, 0);
  assert.equal(rInside.inBrowser, 1);
  assert.equal(rInside.totalBlack, 1);
  assert.equal(rInside.blackShare, 0.25);
  assert.equal(rInside.outsideShare, 0);
  assert.equal(rInside.outsideBbox, null);
  assert.deepEqual(rInside.allBbox, [0, 0, 64, 64]);
  assert.deepEqual(rInside.inBrowserBbox, [0, 0, 64, 64]);

  // Tile (0,0)-(64,64) straddling Browser right edge (browser width 48 -> tile center 32 is inside, but x=48..64 spills outside)
  const rStraddle = analyzeBlackTiles(insideOnly, { x: 0, y: 0, w: 48, h: 64 });
  assert.equal(rStraddle.outsideBrowser, 1, 'tile spilling outside Browser bounds must fail outsideBrowser === 0');
  assert.equal(rStraddle.inBrowser, 0, 'tile spilling outside Browser bounds must not be classified as inBrowser');
  assert.equal(rStraddle.totalBlack, 1);
  assert.deepEqual(rStraddle.outsideBbox, [0, 0, 64, 64]);
  assert.deepEqual(rStraddle.allBbox, [0, 0, 64, 64]);
  assert.equal(rStraddle.inBrowserBbox, null);

  // Both an inside-Browser black tile (0,0) and an outside-Browser black tile (64,64)
  const mixed = makePic(128, 128, (x, y) => ((x < 64 && y < 64) || (x >= 64 && y >= 64) ? [0, 0, 0] : [30, 30, 30]));
  const rMixed = analyzeBlackTiles(mixed, { x: 0, y: 0, w: 64, h: 64 });
  assert.equal(rMixed.outsideBrowser, 1);
  assert.equal(rMixed.inBrowser, 1);
  assert.equal(rMixed.totalBlack, 2);
  assert.equal(rMixed.blackShare, 0.5);
  assert.equal(rMixed.outsideShare, 0.25);
  assert.deepEqual(rMixed.outsideBbox, [64, 64, 128, 128]);
  assert.deepEqual(rMixed.allBbox, [0, 0, 128, 128]);
  assert.deepEqual(rMixed.inBrowserBbox, [0, 0, 64, 64]);
});
