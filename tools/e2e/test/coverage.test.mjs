// The coverage (coverage.mjs): the TSV reads, the minimums, the rule of a covered feature, and the duplicate IDs (the features of a directory, in a temporary directory of the repository).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeCoverage, parseMin, parseTsv, readFeatures } from '../coverage.mjs';
import { legacyScenario } from '../lib/scenario.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');

test('parseTsv reads the header and skips # lines and empty lines', () => {
  const rows = parseTsv('# a comment\nid\tkind\tname\nmenus/menu/file\tmenu\tFile\n\n');
  assert.deepEqual(rows, [{ id: 'menus/menu/file', kind: 'menu', name: 'File' }]);
});

test('parseMin needs the two lines', () => {
  assert.deepEqual(parseMin('scenarios\t80\ncoverage\t0.9\n'), { scenarios: 80, coverage: 0.9 });
  assert.throws(() => parseMin('coverage\t0.9\n'), /scenarios and coverage/);
});

test('a feature is covered by a passing scenario that is not marked; a marked or failed or skipped one does not count', () => {
  const features = [{ id: 'page/module/a', area: 'page' }, { id: 'page/module/b', area: 'page' }, { id: 'menus/menu/file', area: 'menus' }];
  const rows = [{ servedHeadersMatch: true, accessGate: true, scenarios: [
    { id: 'page/x', area: 'page', ok: true, expectFail: null, covers: ['page/module/a'] },
    { id: 'page/y', area: 'page', ok: true, expectFail: '#1', covers: ['page/module/b'] },
    { id: 'menus/z', area: 'menus', ok: false, expectFail: null, covers: ['menus/menu/file'] },
    { id: 'menus/w', area: 'menus', ok: true, expectFail: null, skipped: true, covers: ['menus/menu/file'] },
  ] }];
  const c = computeCoverage({ features, rows, mins: { page: { scenarios: 1, coverage: 0.5 } } });
  assert.equal(c.total, 3);
  assert.equal(c.covered, 1);
  assert.equal(c.perArea.page.features, 2);
  assert.equal(c.perArea.page.covered, 1);
  assert.equal(c.perArea.page.ratio, 0.5);
  assert.equal(c.perArea.page.scenarios, 1);
  assert.deepEqual(c.perArea.page.min, { scenarios: 1, coverage: 0.5 });
  assert.deepEqual(c.perArea.page.expectFail, { total: 1, failed: 0, unexpectedPass: 1 });
  assert.deepEqual(c.expectFail, { total: 1, failed: 0, unexpectedPass: 1 });
  assert.equal(c.perArea.menus.covered, 0);
  assert.equal(c.perArea.menus.scenarios, 0);
  assert.deepEqual(c.perArea.menus.expectFail, { total: 0, failed: 0, unexpectedPass: 0 });
  assert.equal(c.perArea.menus.min, null);
});

test('S-03 expectFail burndown: marked scenarios are never added to scenarios/covered/unknownCovers, deduplicate across displays, and separate failed vs unexpectedPass', () => {
  const features = [
    { id: 'page/module/a', area: 'page' },
    { id: 'page/module/b', area: 'page' },
    { id: 'audio/play/kick', area: 'audio' },
  ];
  const rows = [
    {
      servedHeadersMatch: true,
      accessGate: true,
      error: null,
      scenarios: [
        { id: 'page/ok-unmarked', area: 'page', ok: true, expectFail: null, covers: ['page/module/a'] },
        { id: 'page/known-fail', area: 'page', ok: false, expectFail: '#1953', covers: ['page/module/b', 'page/unknown/ignored-when-marked'] },
        { id: 'page/stale-pass', area: 'page', ok: true, expectFail: '#1953', covers: ['page/module/b'] },
        { id: 'page/flaky-marked', area: 'page', ok: false, expectFail: 'new', covers: ['page/module/b'] },
        { id: 'page/errored-marked', area: 'page', ok: true, error: 'Target crashed', expectFail: 'new', covers: ['page/module/b'] },
        { id: 'page/skipped-marked', area: 'page', ok: false, skipped: true, expectFail: 'new', covers: ['page/module/b'] },
        { id: 'audio/known-fail', area: 'audio', ok: false, expectFail: ['new'], covers: ['audio/play/kick'] },
        { id: 'language-switch-all-7', name: 'language-switch-all-7', area: 'regression', ok: false, expectFail: ['#1395', 'new'], covers: [] },
      ],
    },
    {
      servedHeadersMatch: true,
      accessGate: true,
      error: null,
      scenarios: [
        { id: 'page/ok-unmarked', area: 'page', ok: true, expectFail: null, covers: ['page/module/a'] },
        { id: 'page/known-fail', area: 'page', ok: false, expectFail: '#1953', covers: ['page/module/b'] },
        // Same marked scenario unexpectedly passes on second display -> counts once in total & unexpectedPass
        { id: 'page/flaky-marked', area: 'page', ok: true, expectFail: 'new', covers: ['page/module/b'] },
      ],
    },
  ];
  const c = computeCoverage({ features, rows, mins: { page: { scenarios: 1, coverage: 0.5 } } });
  assert.equal(c.total, 3);
  assert.equal(c.covered, 1);
  assert.equal(c.unknownCovers, 0);
  assert.equal(c.perArea.page.scenarios, 1);
  assert.equal(c.perArea.page.covered, 1);
  // page distinct non-skipped marked: known-fail (failed), stale-pass (unexpectedPass), flaky-marked (unexpectedPass), errored-marked (failed)
  assert.deepEqual(c.perArea.page.expectFail, { total: 4, failed: 2, unexpectedPass: 2 });
  assert.equal(c.perArea.audio.scenarios, 0);
  assert.deepEqual(c.perArea.audio.expectFail, { total: 1, failed: 1, unexpectedPass: 0 });
  // Top-level includes page (4) + audio (1) + regression (1) = 6 total, 4 failed, 2 unexpectedPass
  assert.deepEqual(c.expectFail, { total: 6, failed: 4, unexpectedPass: 2 });
});

test('a cover that is not a known feature is counted apart', () => {
  const c = computeCoverage({ features: [{ id: 'page/module/a', area: 'page' }], rows: [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ id: 'p', area: 'page', ok: true, expectFail: null, covers: ['page/module/zzz'] }] }] });
  assert.equal(c.unknownCovers, 1);
  assert.equal(c.covered, 0);
});

test('readFeatures: the IDs of the directory and of generated/, and a duplicate ID is an error', () => {
  const dir = fs.mkdtempSync(path.join(repo, 'tools', 'e2e', '.tmp-test-cov-'));
  try {
    fs.mkdirSync(path.join(dir, 'generated'));
    fs.writeFileSync(path.join(dir, 'page.tsv'), 'id\tkind\npage/module/a\tmodule\n');
    fs.writeFileSync(path.join(dir, 'generated', 'page.tsv'), 'id\tkind\npage/module/b\tmodule\n');
    assert.deepEqual(readFeatures(dir).map((f) => f.id), ['page/module/a', 'page/module/b']);
    fs.writeFileSync(path.join(dir, 'generated', 'page.tsv'), 'id\tkind\npage/module/a\tmodule\n');
    assert.throws(() => readFeatures(dir), /duplicate feature id page\/module\/a/);
    fs.writeFileSync(path.join(dir, 'generated', 'page.tsv'), 'id\tkind\nnothing/x/y\tx\n');
    assert.throws(() => readFeatures(dir), /not of a known area/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the features of the repository have no duplicate ID (the hand-written and the generated ones)', () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  assert.equal(new Set(features.map((f) => f.id)).size, features.length);
});

test('the Event editor value, close and minimize and the plugin picker value are covered by their scenarios (no expectFail mark, no unknown cover)', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  const scenarios = [];
  for (const name of ['event-value', 'event-close', 'event-minimize', 'plugin-value']) {
    const file = path.join(repo, 'tools', 'e2e', 'scenarios', 'windows', `${name}.mjs`);
    const mod = await import(pathToFileURL(file).href);
    scenarios.push({ ...mod.default, ok: true, skipped: false });
  }
  const c = computeCoverage({ features, rows: [{ servedHeadersMatch: true, accessGate: true, scenarios }] });
  assert.equal(c.unknownCovers, 0);
  assert.equal(c.covered, 4);
});

test('the Event editor maximize scenario lists its feature (burndown: expectFail new or null); marked it does not cover it, and unmarked it does', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  const file = path.join(repo, 'tools', 'e2e', 'scenarios', 'windows', 'event-maximize.mjs');
  const sc = (await import(pathToFileURL(file).href)).default;
  assert.deepEqual(sc.covers, ['windows/op/maximize']);
  assert.ok(sc.expectFail === 'new' || sc.expectFail === null, `expected expectFail 'new' or null, got ${JSON.stringify(sc.expectFail)}`);
  assert.equal(sc.expectStop, null);
  assert.ok(features.some((f) => f.id === 'windows/op/maximize' && f.file === 'windows.tsv'));
  const row = (expectFail) => [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ ...sc, ok: true, skipped: false, expectFail }] }];
  const marked = computeCoverage({ features, rows: row('new') });
  assert.equal(marked.unknownCovers, 0);
  assert.equal(marked.perArea.windows.covered, 0);
  assert.equal(marked.perArea.windows.scenarios, 0);
  assert.deepEqual(marked.perArea.windows.expectFail, { total: 1, failed: 0, unexpectedPass: 1 });
  const unmarked = computeCoverage({ features, rows: row(null) });
  assert.equal(unmarked.unknownCovers, 0);
  assert.equal(unmarked.perArea.windows.covered, 1);
  assert.equal(unmarked.perArea.windows.scenarios, 1);
  assert.deepEqual(unmarked.perArea.windows.expectFail, { total: 0, failed: 0, unexpectedPass: 0 });
  const live = computeCoverage({ features, rows: [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ ...sc, ok: true, skipped: false }] }] });
  assert.deepEqual(live, sc.expectFail === null ? unmarked : marked);
});

test('the riff notes scenario is registered in the regression set and covers windows/piano/riff (no expectFail mark, no unknown cover)', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  const index = fs.readFileSync(path.join(repo, 'tools', 'e2e', 'scenarios', 'regression', 'index.mjs'), 'utf8');
  assert.match(index, /^import r22 from '\.\/r22-riff-notes-added\.mjs';$/m);
  assert.match(index, /export default \[[^\]]*\br22\b[^\]]*\];/s);
  const { default: r22 } = await import(pathToFileURL(path.join(repo, 'tools', 'e2e', 'scenarios', 'regression', 'r22-riff-notes-added.mjs')).href);
  const sc = legacyScenario(r22, 'regression');
  assert.equal(sc.name, 'riff-notes-added');
  assert.deepEqual(sc.covers, ['windows/piano/riff']);
  assert.equal(sc.expectFail, null);
  assert.equal(sc.expectStop, null);
  const c = computeCoverage({ features, rows: [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ ...sc, ok: true, skipped: false }] }] });
  assert.equal(c.unknownCovers, 0);
  assert.equal(c.covered, 1);
});

test('each Welcome feature has an unmarked startup scenario', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  for (const [name, action] of [['project-open-start', 'open'], ['project-value', 'value'], ['project-close', 'close']]) {
    const { default: scenario } = await import(`../scenarios/windows/${name}.mjs`);
    const id = `windows/project/${action}`;
    assert.ok(features.some((feature) => feature.id === id));
    assert.deepEqual(scenario.covers, [id]);
    assert.equal(scenario.atStartup, true);
    assert.equal(scenario.expectFail, null);
    assert.equal(scenario.expectStop, null);
  }
});

test('Browser strip slots 3, 6 and 7 each have an unmarked scenario', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  for (const slot of [3, 6, 7]) {
    const { default: scenario } = await import(`../scenarios/windows/browser-tab-${slot}.mjs`);
    const id = `windows/browser/tab-${slot}`;
    assert.ok(features.some((feature) => feature.id === id));
    assert.deepEqual(scenario.covers, [id]);
    assert.equal(scenario.expectFail, null);
    assert.equal(scenario.expectStop, null);
  }
});

test('the scenario of the window size after a restart lists its feature (a row of settings.tsv, burndown: expectFail new or null); marked it does not cover it, and unmarked it does', async () => {
  const features = readFeatures(path.join(repo, 'tools', 'e2e', 'features'));
  const file = path.join(repo, 'tools', 'e2e', 'scenarios', 'settings', 'ui-scale-window-size-after-restart.mjs');
  const sc = (await import(pathToFileURL(file).href)).default;
  assert.deepEqual(sc.covers, ['settings/value/ui-scale-window-size']);
  assert.ok(sc.expectFail === 'new' || sc.expectFail === null, `expected expectFail 'new' or null, got ${JSON.stringify(sc.expectFail)}`);
  assert.equal(sc.expectStop, null);
  assert.ok(features.some((f) => f.id === 'settings/value/ui-scale-window-size' && f.file === 'settings.tsv'));
  const row = (expectFail) => [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ ...sc, ok: true, skipped: false, expectFail }] }];
  const marked = computeCoverage({ features, rows: row('new') });
  assert.equal(marked.unknownCovers, 0);
  assert.equal(marked.perArea.settings.covered, 0);
  assert.equal(marked.perArea.settings.scenarios, 0);
  assert.deepEqual(marked.perArea.settings.expectFail, { total: 1, failed: 0, unexpectedPass: 1 });
  const unmarked = computeCoverage({ features, rows: row(null) });
  assert.equal(unmarked.unknownCovers, 0);
  assert.equal(unmarked.perArea.settings.covered, 1);
  assert.equal(unmarked.perArea.settings.scenarios, 1);
  assert.deepEqual(unmarked.perArea.settings.expectFail, { total: 0, failed: 0, unexpectedPass: 0 });
  const live = computeCoverage({ features, rows: [{ servedHeadersMatch: true, accessGate: true, scenarios: [{ ...sc, ok: true, skipped: false }] }] });
  assert.deepEqual(live, sc.expectFail === null ? unmarked : marked);
});
