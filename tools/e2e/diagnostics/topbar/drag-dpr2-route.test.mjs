// drag-dpr2-route.tsv stores the raw `hit:` notes from the two drag scenarios at 4k-dpr2 (Issue #2837).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scenariosDir = path.resolve(here, '../../scenarios/topbar');
const TSV = path.join(here, 'drag-dpr2-route.tsv');
const SCENARIOS = ['topbar/drag-twpcontrol', 'topbar/drag-splitter-1'];
const ACTIONS_RUN = 'https://github.com/signature-studio/signature-studio/actions/runs/51442971486';
// the format of the engine's pointer trace line (HIT in tools/e2e/lib/input.mjs)
const HIT = /^hit: (move|down|up) btn=(-?\d+) first=(0x[0-9a-f]+|0) final=(0x[0-9a-f]+|0) ht=(-?\d+) captured=([01]) ptr=(-?\d+),(-?\d+)$/;

const scenarioSource = (file) => fs.readFileSync(path.join(scenariosDir, file), 'utf8');

function tsvRows() {
  return fs.readFileSync(TSV, 'utf8').split('\n').filter((l) => l !== '').map((l) => l.split('\t'));
}

test('drag-twpcontrol は tracedPartOperation で drag を行い、expectFail を持たない', () => {
  const src = scenarioSource('drag-twpcontrol.mjs');
  assert.match(src, /import \{ tracedPartOperation \} from '\.\/_part-trace\.mjs';/);
  assert.match(src, /return tracedPartOperation\(guest, 'twpcontrol', 'drag'\);/);
  assert.doesNotMatch(src, /expectFail/);
});

test('drag-splitter-1 は expectFail: new を残す', () => {
  assert.match(scenarioSource('drag-splitter-1.mjs'), /expectFail: 'new',/);
});

test('drag-dpr2-route.tsv のヘッダは scenario・display・line の 3 列', () => {
  const [header] = tsvRows();
  assert.deepEqual(header, ['scenario', 'display', 'line']);
});

test('TSV の各行は 4k-dpr2 の対象シナリオの hit: 行で、engine の trace 行の形式に一致する', () => {
  const rows = tsvRows().slice(1);
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(row.length, 3);
    const [scenario, display, line] = row;
    assert.ok(SCENARIOS.includes(scenario), `対象外のシナリオ: ${scenario}`);
    assert.equal(display, '4k-dpr2');
    assert.match(line, HIT);
  }
});

test('2 シナリオそれぞれに hit: down と hit: up の行がある（down は up より前、up は末尾）', () => {
  const rows = tsvRows().slice(1);
  const excerpts = [];
  for (const id of SCENARIOS) {
    const lines = rows.filter(([scenario]) => scenario === id).map(([, , line]) => line);
    const downs = lines.flatMap((l, i) => (l.startsWith('hit: down ') ? [i] : []));
    const ups = lines.flatMap((l, i) => (l.startsWith('hit: up ') ? [i] : []));
    assert.equal(downs.length, 1, `${id}: hit: down の行が 1 行でない`);
    assert.equal(ups.length, 1, `${id}: hit: up の行が 1 行でない`);
    assert.ok(downs[0] < ups[0], `${id}: hit: down が hit: up より後`);
    assert.equal(ups[0], lines.length - 1, `${id}: hit: up が末尾でない`);
    assert.ok(lines[0].startsWith('hit: move '), `${id}: 先頭が hit: move でない`);
    for (const l of lines.slice(1, downs[0])) assert.ok(l.startsWith('hit: move '), `${id}: move でない行: ${l}`);
    for (const l of lines.slice(downs[0] + 1, ups[0])) assert.ok(l.startsWith('hit: move '), `${id}: move でない行: ${l}`);
    excerpts.push(`${id} (4k-dpr2)`, lines[downs[0]], lines[ups[0]]);
  }
  // The harness copies accept stdout into the PR body. Keep these excerpts short and unmodified.
  console.log([`Source Actions run: ${ACTIONS_RUN}`, ...excerpts].join('\n'));
});
