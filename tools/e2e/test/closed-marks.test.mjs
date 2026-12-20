// A closed Issue is never a mark (Issue #1534, E2E-04): no file of tools/e2e/scenarios or tools/e2e/lib names one as a quoted '#<番号>' mark, and no row of tools/e2e/features/**/*.tsv names one in expectFail/expectStop or an unimplemented build note (scanFeatureTsvMarks).
// Layer 1 (ci.yml): VM-isolated 2-job `audit-expect-fail-scan` -> `audit-expect-fail` verifies all static literal marks are live OPEN via GitHub GraphQL (zero PR code in token-bearing VM).
// Layer 2 (this HRN-01-locked Tier-0 test): imports every runtime scenario via run.mjs (`loadArea` / `loadLegacySet`), verifies every scenario & mark array is non-Proxy, frozen, and uses own-data descriptors (no getters/Proxies), and asserts 100% runtime-vs-static parity against Layer 1's pure-data scan.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { scanExpectFailMarks, scanFeatureTsvMarks } from '../lib/audit-expect-fail.mjs';
import { AREAS, marksOf } from '../lib/scenario.mjs';
import { loadArea, loadLegacySet } from '../run.mjs';
import { CLOSED_ISSUES } from '../scenarios/plugins/_generate.mjs';

// Single source of truth for plugin & tracker closures (`CLOSED_ISSUES` in _generate.mjs), plus non-plugin historical closures from 2026-11-28.
const HISTORICAL_NON_PLUGIN_CLOSED = [
  1382, 1386, 1406, 1411, 1415, 1416, 1419, 1421, 1429, 1499, 1502, 1503, 1504, 1505,
];
const CLOSED = [...new Set([...CLOSED_ISSUES.map((m) => Number(m.slice(1))), ...HISTORICAL_NON_PLUGIN_CLOSED])].sort(
  (a, b) => a - b,
);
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

/** validates that every runtime scenario is a non-Proxy frozen object with own-data expectFail/expectStop descriptors and zero closed or statically-smuggled `#<N>` marks */
function findRuntimeParityViolations(scenarios, staticIssueMarkSet) {
  const closed = [];
  const smuggled = [];
  const dynamic = [];
  for (const sc of scenarios) {
    if (!sc || typeof sc !== 'object' || types.isProxy(sc) || !Object.isFrozen(sc)) {
      dynamic.push(`${sc?.id ?? '?'}:proxy-or-unfrozen`);
      continue;
    }
    for (const prop of ['expectFail', 'expectStop']) {
      const desc = Object.getOwnPropertyDescriptor(sc, prop);
      if (!desc || !Object.hasOwn(desc, 'value') || desc.get || desc.set) {
        dynamic.push(`${sc.id}:${prop}:not-own-data`);
        continue;
      }
      const raw = desc.value;
      if (raw !== null && typeof raw !== 'string' && !Array.isArray(raw)) {
        dynamic.push(`${sc.id}:${prop}:non-string-mark`);
        continue;
      }
      if (Array.isArray(raw)) {
        if (types.isProxy(raw) || !Object.isFrozen(raw) || raw.length === 0) {
          dynamic.push(`${sc.id}:${prop}:proxy-or-unfrozen-or-empty-array`);
          continue;
        }
        let badElem = false;
        for (let i = 0; i < raw.length; i += 1) {
          const ed = Object.getOwnPropertyDescriptor(raw, i);
          if (!ed || !Object.hasOwn(ed, 'value') || ed.get || ed.set || typeof ed.value !== 'string') {
            dynamic.push(`${sc.id}:${prop}[${i}]:not-own-string`);
            badElem = true;
          }
        }
        if (badElem) continue;
      }
      for (const m of marksOf(raw)) {
        if (m === 'new') continue;
        if (!/^#[1-9][0-9]*$/.test(m)) {
          dynamic.push(`${sc.id}:${prop}:malformed-mark:${JSON.stringify(m)}`);
          continue;
        }
        if (CLOSED_SET.has(m)) closed.push(`${sc.id}:${m}`);
        if (!staticIssueMarkSet.has(m)) smuggled.push(`${sc.id}:${m}`);
      }
    }
  }
  return { closed, smuggled, dynamic };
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
  const hits = files.flatMap((f) =>
    closedMarksIn(fs.readFileSync(f, 'utf8')).map((h) => `${path.relative(e2e, f)}:${h}`),
  );
  assert.deepEqual(hits, []);

  const featScan = scanFeatureTsvMarks(path.join(e2e, 'features'));
  assert.ok(featScan.totalFiles >= 13, `${featScan.totalFiles} feature TSV files scanned`);
  const closedFeatHits = featScan.entries.filter((e) => CLOSED_SET.has(e.mark));
  assert.deepEqual(closedFeatHits, []);
});

test('E2E-04 Layer 2: 100% of live runtime scenario marks (via run.mjs loaders) are non-Proxy frozen own-data properties matching static pure-data scan', async () => {
  const scenariosRoot = path.join(e2e, 'scenarios');
  const legacySets = fs
    .readdirSync(scenariosRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(scenariosRoot, d.name, 'index.mjs')))
    .map((d) => d.name)
    .sort();
  assert.ok(
    legacySets.includes('smoke') && legacySets.includes('regression'),
    'expected smoke and regression legacy sets',
  );

  const loaded = [];
  for (const area of AREAS) loaded.push(...(await loadArea(area)));
  for (const set of legacySets) loaded.push(...(await loadLegacySet(set)));
  assert.ok(loaded.length > 1000, `expected >1000 live scenarios loaded, got ${loaded.length}`);

  const staticScan = scanExpectFailMarks(scenariosRoot);
  const staticIssueMarks = new Set(staticScan.entries.map((e) => e.mark).filter((m) => /^#\d+$/.test(m)));
  const { closed, smuggled, dynamic } = findRuntimeParityViolations(loaded, staticIssueMarks);
  assert.deepEqual(dynamic, [], 'runtime scenarios must be non-Proxy frozen objects with own-data mark descriptors');
  assert.deepEqual(closed, [], 'runtime scenario marks must never reference a closed Issue');
  assert.deepEqual(
    smuggled,
    [],
    'every runtime scenario #<N> mark must appear in the static pure-data scan (prevents JS obfuscation bypasses)',
  );

  // Behavioral proof (using repo-local .tmp-* dir per AGENTS.md): obfuscated, getter, Proxy, and unfrozen scenarios all fail closed.
  const tmp = fs.mkdtempSync(path.join(e2e, '.tmp-closed-marks-'));
  try {
    const smuggledSamples = [
      [
        'unicode.mjs',
        "export default Object.freeze({ id: 'plugins/unicode', expect\\u0046ail: '#1953', expectStop: null });\n",
      ],
      [
        'subscript.mjs',
        "const k = 'expect' + 'Fail'; const s = { id: 'plugins/sub', expectStop: null }; s[k] = '#2599'; export default Object.freeze(s);\n",
      ],
      [
        'entries.mjs',
        "const extra = Object.fromEntries([['expect' + 'Fail', '#2598']]);\nexport default Object.freeze({ id: 'plugins/entries', expectStop: null, ...extra });\n",
      ],
      [
        'nested-key.mjs',
        "const ks = ['expect' + 'Fail'];\nexport default Object.freeze({ id: 'plugins/nested', expectStop: null, [ks[0]]: '#2597' });\n",
      ],
    ];
    for (const [name, src] of smuggledSamples) {
      const f = path.join(tmp, name);
      fs.writeFileSync(f, src);
      const mod = await import(`${pathToFileURL(f).href}?t=${Date.now()}`);
      const scan = scanExpectFailMarks(tmp);
      const staticSet = new Set(scan.entries.map((e) => e.mark).filter((m) => /^#\d+$/.test(m)));
      const res = findRuntimeParityViolations([mod.default], staticSet);
      assert.equal(res.dynamic.length, 0, `expected static frozen shape for ${name}`);
      assert.equal(res.smuggled.length, 1, `expected obfuscated runtime mark in ${name} to fail as smuggled`);
      if (name === 'unicode.mjs') {
        assert.equal(res.closed.length, 1, 'expected closed runtime mark #1953 in unicode.mjs to trigger res.closed');
      }
      fs.unlinkSync(f);
    }

    const dynamicSamples = [
      [
        'getter.mjs',
        "let n = 0;\nexport default Object.freeze({ id: 'plugins/getter', get expectFail() { return ++n === 1 ? '#2521' : '#1953'; }, expectStop: null });\n",
      ],
      [
        'proxy.mjs',
        "let n = 0;\nexport default new Proxy(Object.freeze({ id: 'plugins/proxy', expectFail: '#2521', expectStop: null }), { get(t, k, r) { return k === 'expectFail' && ++n > 1 ? '#1953' : Reflect.get(t, k, r); } });\n",
      ],
      ['unfrozen.mjs', "export default { id: 'plugins/unfrozen', expectFail: '#2521', expectStop: null };\n"],
      [
        'tostring-obj.mjs',
        "let n = 0;\nexport default Object.freeze({ id: 'plugins/tostring', expectFail: Object.freeze({ toString() { return ++n === 1 ? 'new' : '#1953'; } }), expectStop: null });\n",
      ],
      [
        'tostring-arr.mjs',
        "let n = 0;\nexport default Object.freeze({ id: 'plugins/tostring-arr', expectFail: Object.freeze([Object.freeze({ toString() { return ++n === 1 ? 'new' : '#1953'; } })]), expectStop: null });\n",
      ],
      [
        'trailing-space.mjs',
        "export default Object.freeze({ kind: 'scenario', area: 'plugins', id: 'plugins/space', expectFail: '#1953 ', expectStop: null });\n",
      ],
      [
        'leading-zero.mjs',
        "export default Object.freeze({ kind: 'scenario', area: 'plugins', id: 'plugins/zero', expectFail: '#01953', expectStop: null });\n",
      ],
      [
        'empty-str.mjs',
        "export default Object.freeze({ kind: 'scenario', area: 'plugins', id: 'plugins/empty', expectFail: '', expectStop: null });\n",
      ],
      [
        'empty-arr.mjs',
        "export default Object.freeze({ kind: 'scenario', area: 'plugins', id: 'plugins/empty-arr', expectFail: Object.freeze([]), expectStop: null });\n",
      ],
    ];
    const openSet = new Set(['#2521']);
    for (const [name, src] of dynamicSamples) {
      const f = path.join(tmp, name);
      fs.writeFileSync(f, src);
      const mod = await import(`${pathToFileURL(f).href}?t=${Date.now()}`);
      const res = findRuntimeParityViolations([mod.default], openSet);
      assert.ok(res.dynamic.length > 0, `expected dynamic/getter/Proxy/unfrozen scenario ${name} to fail closed`);
      fs.unlinkSync(f);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
