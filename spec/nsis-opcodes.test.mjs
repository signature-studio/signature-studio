#!/usr/bin/env node
// 標準 NSIS の命令番号ではなく、このインストーラで根拠のある番号だけを分類する。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { EW_CREATEDIR, EW_EXTRACTFILE, EW_SETFILEATTRIBUTES, NON_BRANCH_UNKNOWN_OPCODES, OP_ASSIGNVAR, OPCODE_TABLE, classifyOpcode } from '../app/scripts/lib/nsis.mjs';

test('既知の命令は 10・11・20・27 の 4 件に限る', () => {
  const known = [
    { number: 10, name: 'EW_SETFILEATTRIBUTES', cls: 'a' },
    { number: 11, name: 'EW_CREATEDIR', cls: 'a' },
    { number: 20, name: 'EW_EXTRACTFILE', cls: 'a' },
    { number: 27, name: 'OP_ASSIGNVAR', cls: 'c' },
  ];
  assert.deepEqual([EW_SETFILEATTRIBUTES, EW_CREATEDIR, EW_EXTRACTFILE, OP_ASSIGNVAR], known.map((r) => r.number));
  assert.deepEqual(OPCODE_TABLE, known);
  for (const row of known) assert.deepEqual(classifyOpcode(row.number), row);
});

test('飛び先の候補から外す番号は 33 だけ。分類表には入れず(代入の追跡は unknown のまま)、30 は外さない', () => {
  assert.deepEqual(NON_BRANCH_UNKNOWN_OPCODES, [33]);
  assert.equal(classifyOpcode(33).cls, 'unknown');
  assert.equal(OPCODE_TABLE.some((r) => r.number === 33), false);
  assert.equal(NON_BRANCH_UNKNOWN_OPCODES.includes(30), false);
});

test('番号 30(標準の EW_INTCMP に当たる物)は分類表に入れず、未分類のまま飛び先の候補に残す(spec/nsis-source-evidence.tsv 用途 3)', () => {
  assert.equal(classifyOpcode(30).cls, 'unknown');
  assert.equal(OPCODE_TABLE.some((r) => r.number === 30), false);
  assert.equal(NON_BRANCH_UNKNOWN_OPCODES.includes(30), false);
});

test('未確認の番号と標準版の代入番号は unknown として返す', () => {
  const known = new Set([10, 11, 20, 27]);
  for (let n = -1; n <= 100; n++) {
    if (!known.has(n)) assert.deepEqual(classifyOpcode(n), { number: n, name: null, cls: 'unknown' });
  }
});

test('分類した番号は、標準 NSIS 3.13 の fileform.h の番号と名前が一致する（代入 27 は標準の 25 と違うので除く）', () => {
  const rows = fs
    .readFileSync(new URL('./nsis-fileform-opcodes.tsv', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => l !== '' && !l.startsWith('#'))
    .slice(1)
    .map((l) => l.split('\t'));
  const standard = new Map(rows.map(([name, number]) => [name, Number(number)]));
  for (const row of OPCODE_TABLE) {
    if (row.name === 'OP_ASSIGNVAR') continue;
    assert.equal(standard.get(row.name), row.number, `${row.name} の番号`);
  }
});

test('根拠の表は、2 つの原本の sha256 を 64 桁の 16 進数で記録する', () => {
  const evidence = fs.readFileSync(new URL('./nsis-source-evidence.tsv', import.meta.url), 'utf8');
  assert.match(evidence, /^# sha256: [0-9a-f]{64} {2}Source\/exehead\/exec\.c$/m);
  assert.match(evidence, /^# sha256: [0-9a-f]{64} {2}Source\/script\.cpp$/m);
});

test('根拠の表は、ジャンプの +1 符号化を示す exec.c の 300 行を本文どおりに記録する（landingSources の t = v - 1 の根拠）', () => {
  const evidence = fs.readFileSync(new URL('./nsis-source-evidence.tsv', import.meta.url), 'utf8');
  assert.match(evidence, /^Source\/exehead\/exec\.c\t300\tint v=resolveaddr\(parm0\)-1;  \/\/ address is -1, since we encode it as \+1$/m);
});
