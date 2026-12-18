// The Installed listing is read from the page's engine log (Issue #1550): the engine writes it once per page, at the first Plugin database open, so a scenario that
// starts later reads it from the page's log, not from its own start. The page is a fake here: the expression is run against a window with the given log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseLines, installedCount, installedOrder } from '../lib/plugins.mjs';

const LISTING = '[err] enum-dir: 4 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\*.*"';
const EFFECTS = '[err] enum-dir: 34 "C:\\Users\\user\\Documents\\Image-Line\\FL Studio\\Presets\\Plugin database\\Installed\\Effects\\*.*"';
const fakeGuest = (lines) => {
  const win = { __app: { engineLog: () => lines } };
  return { ev: async (expr) => new Function('window', `return (${expr});`)(win) };
};

test('the listing written before a scenario starts is in the page log and counts (the scenario does not see it in its own lines)', async () => {
  const page = ['[err] memory-usage: 1', LISTING, EFFECTS, '[err] missing-path: GetFileAttributesW 2 "C:\\x\\Plugin database\\Installed.nfo"'];
  const lines = await databaseLines(fakeGuest(page));
  assert.equal(lines.length, 3);
  assert.equal(installedCount(lines), 4);
});

test('a page without the listing has no count (the lines of the other folders are not the Installed count)', async () => {
  const lines = await databaseLines(fakeGuest(['[err] memory-usage: 1', EFFECTS]));
  assert.equal(installedCount(lines), null);
});

test('an empty page log gives no lines and no count', async () => {
  assert.deepEqual(await databaseLines(fakeGuest([])), []);
  assert.equal(installedCount(await databaseLines(fakeGuest([]))), null);
});

test('databaseLines keeps enum-dir-entries lines alongside Plugin database\\Installed enum-dir lines (#2253)', async () => {
  const entries = '[err] enum-dir-entries: 4 "Effects" "Effects.nfo" "Generators" "Generators.nfo"';
  const page = ['[err] memory-usage: 1', LISTING, entries, EFFECTS];
  const lines = await databaseLines(fakeGuest(page));
  assert.deepEqual(lines, [LISTING, entries, EFFECTS]);
  assert.equal(installedCount(lines), 4);
  assert.deepEqual(installedOrder(lines), ['Effects', 'Generators']);
});
