// The row place of a plugin in the Plugin database's list (Issue #1785): databaseRowPlace gives the index in the listing's order and the row's centre from the measured
// first row and row height. The geometry here is a test value (the measured INSTALLED_ROW is null until #1785 is done).
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseRowPlace, INSTALLED_LIST } from '../lib/plugins.mjs';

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
