// spec/ci/ledger.test.mjs: owner ledger schema + governance doc budget checks (HRN-18, HRN-22, HRN-24).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const exists = (p) => existsSync(join(ROOT, p));

const LEDGER = 'pm-work/ledger/instructions.tsv';
const HEADER = ['id', 'date_jst', 'source', 'text', 'enforcement'];
const WORKFLOWS = new Set(['ci.yml', 'worker.yml', 'review.yml', 'pm.yml', 'quarantine.yml', 'dispatch.yml']);

// Targets that land in sibling Harness V3 PR-V3-4 (bridge Durable Object cutover).
// Remove each entry once the file exists on main; existing files are always checked for real.
const PENDING = new Set([
  'spec/bridge/state-machine.test.mjs',
  'spec/bridge/dependabot.test.mjs',
  'spec/bridge/webhooks.test.mjs',
  'spec/bridge/client-error.test.mjs',
]);

const TOKEN_RES = [
  ['manual', /^manual$/],
  ['guard', /^guard:((?:guard\/[a-z0-9-]+\.sh)|(?:tools\/harness\/[a-z0-9/_-]+\.(?:sh|mjs)))(?:#([a-z0-9]+))?$/],
  ['test', /^test:(spec\/(?:ci|harness|bridge)\/[a-z0-9-]+\.test\.mjs)$/],
  ['ruleset', /^ruleset:([a-z0-9-]+)$/],
  ['workflow', /^workflow:([a-z0-9-]+\.yml)$/],
  ['superseded', /^superseded:(L-\d{3})$/],
  ['adr', /^adr:(ADR-\d{3})$/],
];
const DEAD_REFS = [
  'tools/harness-v2/',
  'pm-work/findings/',
  'HARNESS_V2.md',
  'pm-work/AGENTS.md',
  'spec/workflow.test.sh',
  'spec/guard.test.sh',
  'spec/harness-v2.test.mjs',
];
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function parseLedger() {
  const text = read(LEDGER);
  assert.ok(text.endsWith('\n') && !text.includes('\r'), 'ledger must be LF-terminated without CR');
  const [header, ...rows] = text
    .slice(0, -1)
    .split('\n')
    .map((l) => l.split('\t'));
  return { header, rows };
}

function parseEnforcement(value) {
  return value.split(';').map((tok) => {
    for (const [kind, re] of TOKEN_RES) {
      const m = tok.match(re);
      if (m) return { kind, target: m[1], rule: m[2], tok };
    }
    return { kind: null, tok };
  });
}

const targetPath = ({ kind, target }) => (kind === 'workflow' ? `.github/workflows/${target}` : target);

test('ledger has the fixed 5-column schema', () => {
  const { header, rows } = parseLedger();
  assert.deepEqual(header, HEADER);
  for (const r of rows) {
    assert.equal(r.length, 5, `${r[0]}: expected 5 columns, got ${r.length}`);
    assert.match(r[1], /^\d{4}-\d{2}-\d{2}$/, `${r[0]}: date_jst`);
    assert.ok(r[2].trim() && r[3].trim(), `${r[0]}: source/text must be non-empty`);
  }
});

test('ledger ids are unique and contiguous from L-001', () => {
  const ids = parseLedger().rows.map((r) => r[0]);
  for (const id of ids) assert.match(id, /^L-\d{3}$/);
  assert.equal(new Set(ids).size, ids.length, 'duplicate L- id');
  const nums = ids.map((id) => Number(id.slice(2))).sort((a, b) => a - b);
  nums.forEach((n, i) => assert.equal(n, i + 1, `gap before L-${String(n).padStart(3, '0')}`));
  assert.ok(nums.length >= 136, 'L-136 must be recorded');
});

test('enforcement column uses the structured grammar', () => {
  for (const [id, , , , enf] of parseLedger().rows) {
    const toks = parseEnforcement(enf);
    for (const t of toks) assert.ok(t.kind, `${id}: invalid enforcement token "${t.tok}"`);
    assert.equal(new Set(toks.map((t) => t.tok)).size, toks.length, `${id}: duplicate token`);
    for (const dead of DEAD_REFS) assert.ok(!enf.includes(dead), `${id}: references deleted path ${dead}`);
  }
});

test('every guard/test/workflow target exists on disk', () => {
  const missing = [];
  for (const [id, , , , enf] of parseLedger().rows) {
    for (const t of parseEnforcement(enf)) {
      if (!['guard', 'test', 'workflow'].includes(t.kind)) continue;
      if (t.kind === 'workflow') assert.ok(WORKFLOWS.has(t.target), `${id}: unknown V3 workflow ${t.target}`);
      const p = targetPath(t);
      if (!exists(p)) {
        if (!PENDING.has(p)) missing.push(`${id}: ${p}`);
        continue;
      }
      if (t.rule) assert.ok(read(p).includes(t.rule), `${id}: rule "${t.rule}" not found in ${p}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('superseded and adr targets resolve', () => {
  const { rows } = parseLedger();
  const ids = new Set(rows.map((r) => r[0]));
  const adrs = new Set(
    read('docs/DECISIONS.md')
      .match(/^## (ADR-\d{3})\b/gm)
      .map((h) => h.slice(3)),
  );
  for (const [id, , , , enf] of rows) {
    for (const t of parseEnforcement(enf)) {
      if (t.kind === 'superseded') {
        assert.ok(ids.has(t.target), `${id}: superseded target ${t.target} missing`);
        assert.ok(t.target > id, `${id}: superseded by earlier ${t.target}`);
      }
      if (t.kind === 'adr') assert.ok(adrs.has(t.target), `${id}: ${t.target} missing in docs/DECISIONS.md`);
    }
  }
});

test('governance docs stay within budget and free of dead references', () => {
  assert.ok(statSync(join(ROOT, 'AGENTS.md')).size < 10240, 'AGENTS.md must be < 10,240 bytes');
  assert.ok(statSync(join(ROOT, 'docs/HARNESS_V3.md')).size < 15000, 'docs/HARNESS_V3.md must be < 15,000 bytes');
  for (const p of ['docs/HARNESS_V2.md', 'pm-work/AGENTS.md']) assert.ok(!exists(p), `${p} must stay deleted`);
  for (const p of ['AGENTS.md', 'docs/HARNESS_V3.md']) {
    const body = read(p);
    for (const dead of DEAD_REFS) assert.ok(!body.includes(dead), `${p} references ${dead}`);
  }
  // DECISIONS.md keeps historical paths inside ADRs, but no doc may carry secret identifiers.
  for (const p of ['AGENTS.md', 'docs/HARNESS_V3.md', 'docs/DECISIONS.md']) {
    assert.ok(!UUID_RE.test(read(p)), `${p} must not contain UUIDs (HRN-22)`);
  }
});
