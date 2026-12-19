// The marks and the observations of the plugin scenarios (Issue #1508, S-03): a built-in plugin takes the open batch Issue that lists it, else the open insertion mark
// INSERT_MARK (#2521, S-04 INSTALLED_ROW & built-in plugin insertion); external plugins take EXTERNAL_MARK (#2242); a closed Issue (including NOT_PLANNED #1953/#2039, #1535, #1324, #1544) is
// never a mark (markOf fails closed on closed defaults), passing insertMark: null yields expectFail: null, and no scenario file of plugins/ marks a closed Issue or 'new'.
// Every position scenario puts its plugin into the insert first. The generator's functions (scenarios/plugins/_generate.mjs) are pure: importing it does not write the files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOSED_ISSUES, INSERT_MARK, EXTERNAL_MARK, markOf } from '../scenarios/plugins/_generate.mjs';
import { installedCount, batchIssuesNaming } from '../lib/plugins.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const issuesTsv = fs.readFileSync(path.join(repo, 'pm-work', 'created-issues.tsv'), 'utf8');
const pluginsDir = path.join(repo, 'tools', 'e2e', 'scenarios', 'plugins');
const CLOSED_MARK = new RegExp(`expectFail: .#(${CLOSED_ISSUES.map((n) => n.slice(1)).join('|')}).`);
const titleOf = (n) => (issuesTsv.split(/\r?\n/).map((l) => l.split('\t')).find((f) => f[1] === n) ?? [])[2] ?? '';

const EXPECTED_CLOSED_BATCH = Array.from({ length: 1477 - 1434 + 1 }, (_, i) => `#${1434 + i}`);

test('the closed Issues include the verified closed numbers (#1315..#1635, #1409, retired plugin batch #1434..#1477, and NOT_PLANNED #1953/#2039, E2E-04)', () => {
  const expected = ['#1315', '#1319', '#1324', '#1336', '#1337', '#1338', '#1395', '#1400', '#1409', ...EXPECTED_CLOSED_BATCH, '#1484', '#1527', '#1529', '#1535', '#1544', '#1569', '#1635', '#1953', '#2039'].sort();
  assert.deepEqual([...CLOSED_ISSUES].sort(), expected);
});

test('a built-in plugin takes the open batch Issue that lists it when that batch Issue is not in closed', () => {
  assert.equal(markOf({ name: 'Fruity Center', kind: 'effects', issuesTsv, closed: [] }), '#1438');
  assert.equal(markOf({ name: 'Fruity Wrapper', kind: 'effects', issuesTsv, closed: [] }), '#1451');
  assert.equal(markOf({ name: 'Fruity Wrapper', kind: 'generators', issuesTsv, closed: [] }), '#1471');
  assert.equal(markOf({ name: 'Wasp XT', kind: 'generators', issuesTsv, closed: [] }), '#1477');
  assert.equal(markOf({ name: 'Edison', kind: 'effects', issuesTsv, closed: [] }), '#1435');
});

test('a closed batch Issue is never the mark: retired batches #1434..#1477 fall back to INSERT_MARK (#2521) by default', () => {
  assert.equal(markOf({ name: 'Fruity Center', kind: 'effects', issuesTsv, closed: ['#1438'] }), INSERT_MARK);
  for (const [name, kind] of [
    ['Fruity Center', 'effects'],
    ['Fruity Wrapper', 'effects'],
    ['Fruity Wrapper', 'generators'],
    ['Wasp XT', 'generators'],
    ['Edison', 'effects'],
  ]) {
    assert.equal(markOf({ name, kind, issuesTsv }), INSERT_MARK);
  }
});

test('a row that names one plugin is not a batch: Fruity Balance (#1342 splits its code), Fruity Filter (#1319 closed), FLEX (#1544 closed) and Sytrus take open INSERT_MARK (#2521)', () => {
  assert.match(titleOf('#1342'), /Fruity Balance を/);
  assert.equal(markOf({ name: 'Fruity Balance', kind: 'effects', issuesTsv }), INSERT_MARK);
  assert.equal(markOf({ name: 'Fruity Filter', kind: 'effects', issuesTsv }), INSERT_MARK);
  assert.equal(markOf({ name: 'Fruity Delay 2', kind: 'effects', issuesTsv }), INSERT_MARK);
  assert.equal(markOf({ name: 'Sytrus', kind: 'generators', issuesTsv }), INSERT_MARK);
  assert.equal(markOf({ name: 'FLEX', kind: 'generators', issuesTsv }), INSERT_MARK);
});

test('the external plugins take open EXTERNAL_MARK (#2242, never closed #2039, #1324, or #1336-#1338)', () => {
  for (const name of ['Serum 2', 'OTT', 'Vital']) assert.equal(markOf({ name, kind: 'external', issuesTsv }), EXTERNAL_MARK);
  assert.equal(EXTERNAL_MARK, '#2242');
  assert.equal(CLOSED_ISSUES.includes(EXTERNAL_MARK), false);
  assert.equal(CLOSED_ISSUES.includes('#2039'), true);
  assert.equal(CLOSED_ISSUES.includes('#1324'), true);
});

test('the insertion mark is open S-04 tracking Issue #2521 (never closed #1953 or #1535)', () => {
  assert.equal(INSERT_MARK, '#2521');
  assert.equal(CLOSED_ISSUES.includes(INSERT_MARK), false);
  assert.equal(CLOSED_ISSUES.includes('#1953'), true);
  assert.equal(CLOSED_ISSUES.includes('#1535'), true);
});

test('a name the table does not name takes open INSERT_MARK (#2521), not new or closed #1953/#1535', () => {
  assert.equal(markOf({ name: 'No Such Plugin', kind: 'effects', issuesTsv }), INSERT_MARK);
});

test('S-03 markOf fails closed if insertMark or externalMark is in CLOSED_ISSUES (including #1953/#2039) and supports null for unmarked generation', () => {
  assert.throws(
    () => markOf({ name: 'Fruity Balance', kind: 'effects', issuesTsv, insertMark: '#1535' }),
    /insertMark #1535 is in CLOSED_ISSUES/,
  );
  assert.throws(
    () => markOf({ name: 'Fruity Balance', kind: 'effects', issuesTsv, insertMark: '#1953' }),
    /insertMark #1953 is in CLOSED_ISSUES/,
  );
  assert.throws(
    () => markOf({ name: 'Serum 2', kind: 'external', issuesTsv, externalMark: '#1324' }),
    /externalMark #1324 is in CLOSED_ISSUES/,
  );
  assert.throws(
    () => markOf({ name: 'Serum 2', kind: 'external', issuesTsv, externalMark: '#2039' }),
    /externalMark #2039 is in CLOSED_ISSUES/,
  );
  assert.throws(
    () => markOf({ name: 'Fruity Balance', kind: 'effects', issuesTsv, closed: [...CLOSED_ISSUES, INSERT_MARK] }),
    /insertMark #2521 is in CLOSED_ISSUES/,
  );
  assert.throws(
    () => markOf({ name: 'Serum 2', kind: 'external', issuesTsv, closed: [...CLOSED_ISSUES, EXTERNAL_MARK] }),
    /externalMark #2242 is in CLOSED_ISSUES/,
  );
  assert.equal(markOf({ name: 'Fruity Balance', kind: 'effects', issuesTsv, insertMark: null }), null);
  assert.equal(markOf({ name: 'Fruity Center', kind: 'effects', issuesTsv, closed: [...CLOSED_ISSUES, '#1438'], insertMark: null }), null);
  assert.equal(markOf({ name: 'Serum 2', kind: 'external', issuesTsv, externalMark: null }), null);
});

test('batchIssuesNaming lists the batch rows that list a plugin, in the table order (closed ones included)', () => {
  assert.deepEqual(batchIssuesNaming('Fruity Center', 'effects', issuesTsv), ['#1438']);
  assert.deepEqual(batchIssuesNaming('Fruity Balance', 'effects', issuesTsv), []);
  assert.deepEqual(batchIssuesNaming('Serum 2', 'external', issuesTsv), []);
});

test('installedCount reads the number of names of the Installed listing (the engine line; the largest of the lines)', () => {
  const line = '[err] enum-dir: 3 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\*.*"';
  assert.equal(installedCount([line, '[err] missing-path: GetFileAttributesW 2 "C:\\x\\Plugin database\\Installed.nfo"']), 3);
  assert.equal(installedCount([line, line.replace('enum-dir: 3', 'enum-dir: 2')]), 3);
  assert.equal(installedCount(['[err] enum-dir: 3 "C:\\x\\Plugin database\\Effects\\*.*"']), null);
  assert.equal(installedCount([]), null);
});

test('no scenario file of plugins/ marks a closed Issue (the generated and the hand-written files)', () => {
  const bad = fs.readdirSync(pluginsDir).filter((f) => f.endsWith('.mjs')).filter((f) => CLOSED_MARK.test(fs.readFileSync(path.join(pluginsDir, f), 'utf8')));
  assert.deepEqual(bad, []);
});

test("no generated or preset scenario of plugins/ takes the mark 'new' (an insertion failure is #2521, an external one #2242)", () => {
  const bad = fs.readdirSync(pluginsDir).filter((f) => /^(builtin|external|position|preset)-.*\.mjs$/.test(f)).filter((f) => /expectFail: ['"]new['"]/.test(fs.readFileSync(path.join(pluginsDir, f), 'utf8')));
  assert.deepEqual(bad, []);
});

test('the hand-written presets take the open marks of their plugin: Fruity Balance and Sytrus #2521, Serum 2 #2242', () => {
  const mark = (f) => (fs.readFileSync(path.join(pluginsDir, f), 'utf8').match(/expectFail: '([^']+)'/) ?? [])[1];
  assert.equal(mark('preset-fruity-balance-load.mjs'), INSERT_MARK);
  assert.equal(mark('preset-sytrus-load.mjs'), INSERT_MARK);
  assert.equal(mark('preset-serum-2-load.mjs'), EXTERNAL_MARK);
});

test('no scenario reads the Plugin database log from a position: databaseLines reads the page log (the listing is written once per page, Issue #1550)', () => {
  const smokeDir = path.join(repo, 'tools', 'e2e', 'scenarios', 'smoke');
  const bad = [pluginsDir, smokeDir].flatMap((dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).filter((f) => /databaseLines\(guest, /.test(fs.readFileSync(path.join(dir, f), 'utf8'))));
  assert.deepEqual(bad, []);
});

test('every position scenario puts its plugin into the insert from the Plugin database before it looks for the window', () => {
  const files = fs.readdirSync(pluginsDir).filter((f) => /^position-.*\.mjs$/.test(f));
  assert.ok(files.length > 100, `${files.length} position scenarios`);
  const bad = files.filter((f) => {
    const s = fs.readFileSync(path.join(pluginsDir, f), 'utf8');
    return !/insertFromDatabase\(guest/.test(s) || s.indexOf('insertFromDatabase(guest') > s.indexOf('pluginInDesktop(guest');
  });
  assert.deepEqual(bad, []);
});
