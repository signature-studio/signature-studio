#!/usr/bin/env node
// 標準 NSIS の命令番号ではなく、このインストーラで根拠のある番号だけを分類する。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EW_CREATEDIR, EW_EXTRACTFILE, OP_ASSIGNVAR, OPCODE_TABLE, classifyOpcode } from '../app/scripts/lib/nsis.mjs';

test('既知の命令は 11・20・27 の 3 件に限る', () => {
  const known = [
    { number: 11, name: 'EW_CREATEDIR', cls: 'a' },
    { number: 20, name: 'EW_EXTRACTFILE', cls: 'a' },
    { number: 27, name: 'OP_ASSIGNVAR', cls: 'c' },
  ];
  assert.deepEqual([EW_CREATEDIR, EW_EXTRACTFILE, OP_ASSIGNVAR], known.map((r) => r.number));
  assert.deepEqual(OPCODE_TABLE, known);
  for (const row of known) assert.deepEqual(classifyOpcode(row.number), row);
});

test('未確認の低位番号と標準版の代入番号も unknown として返す', () => {
  const known = new Set([11, 20, 27]);
  for (let n = -1; n <= 100; n++) {
    if (!known.has(n)) assert.deepEqual(classifyOpcode(n), { number: n, name: null, cls: 'unknown' });
  }
});
