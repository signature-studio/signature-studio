// A closed Issue is never a mark (Issue #1534, E2E-04): no file of tools/e2e/scenarios, tools/e2e/lib, or tools/e2e/features/*.tsv names one as a mark (quoted '#<番号>', expectFail/expectStop, or unimplemented build note).
// Includes closed Issues checked on 2026-11-28, retired built-in plugin batch Issues #1434..#1477 (2026-12-17), and closed NOT_PLANNED trackers #1953, #2039.
// Live GitHub Issue state (both COMPLETED and NOT_PLANNED) is additionally gated in ci.yml via `tools/e2e/lib/audit-expect-fail.mjs --gh --fail-on-closed --fail-on-unknown`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanFeatureTsvMarks } from '../lib/audit-expect-fail.mjs';

const CLOSED_PLUGIN_BATCH = Array.from({ length: 1477 - 1434 + 1 }, (_, i) => 1434 + i);
const CLOSED = [1315, 1319, 1324, 1336, 1337, 1338, 1382, 1386, 1395, 1400, 1406, 1409, 1411, 1415, 1416, 1419, 1421, 1429, ...CLOSED_PLUGIN_BATCH, 1484, 1499, 1502, 1503, 1504, 1505, 1527, 1529, 1535, 1544, 1569, 1635, 1953, 2039];
const CLOSED_SET = new Set(CLOSED.map((n) => `#${n}`));
const MARK = new RegExp(`['"]#(${CLOSED.join('|')})['"]`, 'g');
const here = path.dirname(fileURLToPath(import.meta.url));
const e2e = path.resolve(here, '..');

/** the .mjs files under a directory, in any depth */
function mjsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return mjsFiles(p);
    return e.name.endsWith('.mjs') ? [p] : [];
  });
}

/** the closed marks of a text, one line each: `'#<番号>'` with a number of the list */
function closedMarksIn(text) {
  return text.split('\n').flatMap((line, i) => [...line.matchAll(MARK)].map((m) => `${i + 1}: '#${m[1]}'`));
}

test('the closed-mark detector takes a quoted closed number (including NOT_PLANNED #1953/#2039) and ignores an open one, a menu item and a bare number', () => {
  assert.deepEqual(closedMarksIn("  expectFail: '#1499',"), ["1: '#1499'"]);
  assert.deepEqual(closedMarksIn("expectFail: ['#2074', '#1419']"), ["1: '#1419'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1395'"), ["1: '#1395'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1527'"), ["1: '#1527'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1529'"), ["1: '#1529'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1569'"), ["1: '#1569'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1635'"), ["1: '#1635'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1386'"), ["1: '#1386'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1535'"), ["1: '#1535'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#1953'"), ["1: '#1953'"]);
  assert.deepEqual(closedMarksIn('expectFail: "#2039"'), ["1: '#2039'"]);
  assert.deepEqual(closedMarksIn("expectFail: '#2521'"), []);
  assert.deepEqual(closedMarksIn("expectFail: '#2242'"), []);
  assert.deepEqual(closedMarksIn('chooseItem(ctx, ["Add","#5","#5"])'), []);
  assert.deepEqual(closedMarksIn("// #1429 is closed\nconst x = '#14290';"), []);
});

test('no file of tools/e2e/scenarios, tools/e2e/lib, or tools/e2e/features/*.tsv names a closed Issue as a mark', () => {
  const files = [...mjsFiles(path.join(e2e, 'scenarios')), ...mjsFiles(path.join(e2e, 'lib'))];
  assert.ok(files.length > 300, `${files.length} files scanned`);
  const hits = files.flatMap((f) => closedMarksIn(fs.readFileSync(f, 'utf8')).map((h) => `${path.relative(e2e, f)}:${h}`));
  assert.deepEqual(hits, []);

  const featScan = scanFeatureTsvMarks(path.join(e2e, 'features'));
  assert.ok(featScan.totalFiles >= 13, `${featScan.totalFiles} feature TSV files scanned`);
  const closedFeatHits = featScan.entries.filter((e) => CLOSED_SET.has(e.mark));
  assert.deepEqual(closedFeatHits, []);
});
