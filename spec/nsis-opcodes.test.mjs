#!/usr/bin/env node
// spec/nsis-opcodes.test.mjs : app/scripts/lib/nsis.mjs の命令番号の分類表(OPCODE_TABLE・classifyOpcode)を確かめる。
// 1..20 の名前と番号は spec/nsis-fileform-opcodes.tsv と一致する。21 以上は OP_ASSIGNVAR(27) 以外を確定させず、unknown で返す。実物のインストーラは使わない。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EW_EXTRACTFILE, OPCODE_TABLE, classifyOpcode } from '../app/scripts/lib/nsis.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSV = path.join(ROOT, 'spec/nsis-fileform-opcodes.tsv');
const tsvNames = new Map(
  fs
    .readFileSync(TSV, 'utf8')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'))
    .slice(1)
    .map((l) => {
      const [name, number] = l.split('\t');
      return [Number(number), name];
    }),
);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('(a) 既知の 3 命令(11・20・27)の名前・番号・区分', () => {
  const create = classifyOpcode(11);
  assert.equal(create.number, 11);
  assert.equal(create.name, 'EW_CREATEDIR');
  assert.equal(create.cls, 'a');

  const extract = classifyOpcode(20);
  assert.equal(extract.number, 20);
  assert.equal(extract.name, 'EW_EXTRACTFILE');
  assert.equal(extract.cls, 'a');
  assert.equal(EW_EXTRACTFILE, 20);

  const assign = classifyOpcode(27);
  assert.equal(assign.number, 27);
  assert.equal(assign.name, 'OP_ASSIGNVAR');
  assert.equal(assign.cls, 'c');
});

test('(b) 区分 (a)(b)(c) は互いに素で、表の番号は一意', () => {
  const numbers = OPCODE_TABLE.map((r) => r.number);
  assert.equal(new Set(numbers).size, numbers.length);
  for (const r of OPCODE_TABLE) assert.ok(['a', 'b', 'c'].includes(r.cls), `${r.name}: ${r.cls}`);
  const of = (cls) => new Set(OPCODE_TABLE.filter((r) => r.cls === cls).map((r) => r.number));
  const [a, b, c] = ['a', 'b', 'c'].map(of);
  for (const n of a) assert.ok(!b.has(n) && !c.has(n), `${n} は (a) と他の区分に両方ある`);
  for (const n of b) assert.ok(!c.has(n), `${n} は (b) と (c) に両方ある`);
});

test('(c) 表に無い番号は unknown(0・21..26・28 以上・負数)で、表の 21 以上は 27 だけ', () => {
  const unknown = [0, ...range(21, 26), ...range(28, 60), 100, -1];
  for (const n of unknown) {
    const info = classifyOpcode(n);
    assert.equal(info.cls, 'unknown', String(n));
    assert.equal(info.name, null, String(n));
  }
  assert.deepEqual(
    OPCODE_TABLE.filter((r) => r.number > 20).map((r) => r.number),
    [27],
  );
});

test('(d) 区分 (b) の各命令は移動先の位置を持つ(移動先のオペランド、または戻り・停止)', () => {
  const rows = OPCODE_TABLE.filter((r) => r.cls === 'b');
  assert.deepEqual(
    rows.map((r) => r.number),
    [1, 2, 3, 4, 5, 12, 14],
  );
  for (const r of rows) {
    assert.ok(['jump', 'call', 'branch', 'return', 'stop'].includes(r.transfer), `${r.name}: ${r.transfer}`);
    assert.ok(Array.isArray(r.targets), r.name);
    for (const k of r.targets) assert.ok(Number.isInteger(k) && k >= 0 && k < 6, `${r.name}: ${k}`);
    if (r.transfer === 'return' || r.transfer === 'stop') assert.deepEqual(r.targets, [], r.name);
    else assert.ok(r.targets.length > 0, r.name);
  }
  assert.deepEqual(classifyOpcode(2).targets, [0]);
  assert.deepEqual(classifyOpcode(5).targets, [0]);
  assert.deepEqual(classifyOpcode(12).targets, [1, 2]);
  assert.deepEqual(classifyOpcode(14).targets, [0, 1]);
});

test('(e) 1..20 の全番号は spec/nsis-fileform-opcodes.tsv の名前・番号と一致し、いずれかの区分に入る', () => {
  for (const n of range(1, 20)) {
    assert.ok(tsvNames.has(n), `${n} が TSV に無い`);
    const info = classifyOpcode(n);
    assert.equal(info.number, n);
    assert.equal(info.name, tsvNames.get(n), String(n));
    assert.notEqual(info.cls, 'unknown', `${info.name} が区分に無い`);
  }
});
