// The row place of a plugin in the Plugin database's list (Issue #1785): databaseRowPlace gives the index in the listing's order and the row's centre from the measured
// first row and row height. The geometry here is a test value (the measured INSTALLED_ROW is null until #1785 is done).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  databaseHas,
  databaseRowPlace,
  INSTALLED_LIST,
  INSTALLED_ROW,
  installedListings,
  installedOrder,
  parseEnumDirEntries,
  resolveDatabaseRow,
} from '../lib/plugins.mjs';

const ROW = { top: 200, height: 20 };
const ORDER = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta'];

test('the first row: index 0, its centre at top + height / 2, inside the list', () => {
  assert.deepEqual(databaseRowPlace(ORDER, 'Alpha', ROW), { index: 0, y: 210, shown: true });
});

test('the last row of the list (8 rows) lies inside the list area and its centre is at 350', () => {
  assert.deepEqual(databaseRowPlace(ORDER, 'Theta', ROW), { index: 7, y: 350, shown: true });
});

test('a row whose bottom edge passes the list area is placed but not shown', () => {
  const order = [...ORDER, 'Iota'];
  assert.deepEqual(databaseRowPlace(order, 'Iota', ROW), { index: 8, y: 370, shown: false });
});

test('a row above the list area is not shown either (a top offset before the first row)', () => {
  assert.equal(databaseRowPlace(ORDER, 'Alpha', { top: 180, height: 20 }).shown, false);
});

test('a name that is not in the listing gives no place', () => {
  assert.equal(databaseRowPlace(ORDER, 'Kappa', ROW), null);
});

test('the names are compared exactly (a different case is another name)', () => {
  assert.equal(databaseRowPlace(ORDER, 'alpha', ROW), null);
});

test('an empty listing gives no place, for any name', () => {
  assert.equal(databaseRowPlace([], 'Alpha', ROW), null);
});

test('a row that is not measured (null) gives no place, even for a listed name', () => {
  assert.equal(databaseRowPlace(ORDER, 'Alpha', null), null);
});

test('a row height that is not positive, or a top that is not a number, gives no place', () => {
  assert.equal(databaseRowPlace(ORDER, 'Alpha', { top: 200, height: 0 }), null);
  assert.equal(databaseRowPlace(ORDER, 'Alpha', { top: 200, height: -20 }), null);
  assert.equal(databaseRowPlace(ORDER, 'Alpha', { top: Number.NaN, height: 20 }), null);
});

test('the area defaults to the Installed list: a row past its bottom is not shown, one inside is', () => {
  assert.equal(databaseRowPlace(ORDER, 'Theta', ROW, INSTALLED_LIST).shown, true);
  assert.equal(databaseRowPlace(ORDER, 'Theta', { top: 350, height: 20 }).shown, false);
});

const FX_DIR = '[err] enum-dir: 4 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\Fruity\\*.*"';
const FX_ENTRIES = '[err] enum-dir-entries: 4 "Fruity Balance.fst" "Fruity Balance.nfo" "Fruity Filter.fst" "Fruity Filter.nfo"';
const GEN_DIR = '[err] enum-dir: 2 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Generators\\Fruity\\*.*"';
const GEN_ENTRIES = '[err] enum-dir-entries: 2 "Fruity Center.fst" "Sytrus.nfo"';

test('parseEnumDirEntries parses ss_vfs.c sorted entry lines, decodes \\uXXXX escapes, and fails closed on malformed input', () => {
  assert.deepEqual(parseEnumDirEntries(FX_ENTRIES), [
    'Fruity Balance.fst',
    'Fruity Balance.nfo',
    'Fruity Filter.fst',
    'Fruity Filter.nfo',
  ]);
  assert.deepEqual(parseEnumDirEntries('enum-dir-entries: 0'), []);
  assert.deepEqual(parseEnumDirEntries('[err] enum-dir-entries: 1 "Caf\\u00E9 \\u0022A\\u0022.fst"'), ['Café "A".fst']);
  assert.equal(parseEnumDirEntries('[err] enum-dir-entries: 2 "Only One.fst"'), null);
  assert.equal(parseEnumDirEntries('[err] enum-dir-entries: 1 "Unclosed.fst'), null);
  assert.equal(parseEnumDirEntries('[err] enum-dir-entries: 1 "A.fst" stray'), null);
  assert.equal(parseEnumDirEntries('[err] enum-dir-entries: 2 "A.fst""B.fst"'), null);
  assert.equal(parseEnumDirEntries('[err] enum-dir: 1 "C:\\x\\*.*"'), null);
});

test('installedListings and installedOrder pair enum-dir with enum-dir-entries, deduplicate .fst/.nfo, ignore non-Installed dirs, and honor kind', () => {
  const sharedFxDir = '[err] enum-dir: 2 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\Fruity\\*.*"';
  const sharedFxEntries = '[err] enum-dir-entries: 2 "Fruity Balance.fst" "Fruity Center.fst"';
  const lines = [
    '[err] enum-dir-entries: 1 "Orphan.fst"',
    '[err] enum-dir: 1 "C:\\Users\\user\\Projects\\*.*"',
    '[err] enum-dir-entries: 1 "NotInstalled.flp"',
    FX_DIR,
    '[err] memory-usage: 1',
    FX_ENTRIES,
    sharedFxDir,
    sharedFxEntries,
    GEN_DIR,
    GEN_ENTRIES,
  ];
  const listings = installedListings(lines);
  assert.equal(listings.length, 2);
  // Latest listing wins for the same Effects\Fruity path
  assert.deepEqual(listings[0].entries, ['Fruity Balance', 'Fruity Center']);
  assert.deepEqual(listings[1].entries, ['Fruity Center', 'Sytrus']);

  // Disambiguates Effects vs Generators when both contain Fruity Center
  assert.deepEqual(installedOrder(lines, 'Fruity Center', { kind: 'effects' }), ['Fruity Balance', 'Fruity Center']);
  assert.deepEqual(installedOrder(lines, 'Fruity Center', { kind: 'generators' }), ['Fruity Center', 'Sytrus']);
  assert.deepEqual(installedOrder(lines, 'Sytrus'), ['Fruity Center', 'Sytrus']);
  assert.deepEqual(installedOrder(lines, 'Missing Plugin'), []);
  assert.equal(installedOrder([FX_DIR], 'Fruity Balance'), null);

  assert.equal(databaseHas(lines, 'Fruity Balance'), true);
  assert.equal(databaseHas(lines, 'Sytrus.nfo'), true);
  assert.equal(databaseHas(lines, 'NotInstalled.flp'), false);
  assert.equal(databaseHas(lines, 'Orphan'), false);
});

test('resolveDatabaseRow wires enum-dir-entries order and INSTALLED_ROW fail-closed/measured behavior', () => {
  const lines = [FX_DIR, FX_ENTRIES];

  // Missing enum-dir-entries -> order is null
  const noEntries = resolveDatabaseRow([FX_DIR], 'Fruity Balance', { row: ROW });
  assert.equal(noEntries.order, null);
  assert.equal(noEntries.place, null);
  assert.match(noEntries.why, /no enum-dir-entries line/);

  // Absent plugin name -> reported as not in listing even when INSTALLED_ROW is null
  const missing = resolveDatabaseRow(lines, 'Unknown Plugin');
  assert.equal(missing.listed, false);
  assert.equal(missing.place, null);
  assert.match(missing.why, /Unknown Plugin is not in the listing/);

  // Default INSTALLED_ROW (null until measured at 4k-dpr1) -> fails closed cleanly
  assert.equal(INSTALLED_ROW, null);
  const unmeasured = resolveDatabaseRow(lines, 'Fruity Balance');
  assert.equal(unmeasured.listed, true);
  assert.equal(unmeasured.place, null);
  assert.match(unmeasured.why, /INSTALLED_ROW is not measured/);

  // Measured row -> locates exact sorted index and click centre
  const located = resolveDatabaseRow(lines, 'Fruity Filter', { row: ROW });
  assert.equal(located.why, null);
  assert.equal(located.listed, true);
  assert.deepEqual(located.place, { index: 1, y: 230, shown: true });

  // Outside list area -> fails closed
  const offscreen = resolveDatabaseRow(lines, 'Fruity Filter', { row: { top: 350, height: 20 } });
  assert.equal(offscreen.place.shown, false);
  assert.match(offscreen.why, /outside the list area/);
});
