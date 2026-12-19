#!/usr/bin/env node
// spec/nsis-fileform-source.test.mjs : spec/nsis-fileform-opcodes.tsv(NSIS の Source/exehead/fileform.h の命令番号の enum)を確かめる。取得はしない(表だけを読む)。
// (a) 注釈に NSIS の版と 64 桁の sha256 がある。(b) 名前が一意で、番号は前の行以上。(c) EW_CREATEDIR・EW_EXTRACTFILE・EW_ASSIGNVAR の行がある。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSV = path.join(ROOT, 'spec/nsis-fileform-opcodes.tsv');
const lines = fs.readFileSync(TSV, 'utf8').split('\n').filter((l) => l !== '');
const notes = lines.filter((l) => l.startsWith('#'));
const body = lines.filter((l) => !l.startsWith('#'));
const rows = body.slice(1).map((l) => {
  const [name, number, line] = l.split('\t');
  return { name, number: Number(number), line: Number(line) };
});

test('見出し行は name, number, line', () => {
  assert.deepEqual(body[0].split('\t'), ['name', 'number', 'line']);
});

test('(a) 注釈に NSIS の版と 64 桁の sha256 がある', () => {
  assert.match(notes.join('\n'), /NSIS\s*\d+\.\d+/);
  assert.match(notes.join('\n'), /sha256[^\n]*\b[0-9a-f]{64}\b/i);
});

test('(b) 名前は一意で、番号は前の行以上(非減少)', () => {
  const names = rows.map((r) => r.name);
  assert.equal(new Set(names).size, names.length);
  for (const r of rows) assert.ok(Number.isInteger(r.number) && r.number >= 0, `${r.name}: ${r.number}`);
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i].number >= rows[i - 1].number, `${rows[i].name} (${rows[i].number}) < ${rows[i - 1].name} (${rows[i - 1].number})`);
  }
});

test('(c) EW_CREATEDIR・EW_EXTRACTFILE・EW_ASSIGNVAR の行がある', () => {
  const names = new Set(rows.map((r) => r.name));
  for (const want of ['EW_CREATEDIR', 'EW_EXTRACTFILE', 'EW_ASSIGNVAR']) assert.ok(names.has(want), want);
});
