#!/usr/bin/env node
// spec/plugin-import-gap.test.mjs : tools/plugin-layout/import-gap.mjs(PE の import 表を読み、runtime の行が無い import を出す)を確かめる。
// 実物の DLL は使わない。PE32+ の最小の合成ファイルを作る: 名前の import 1 件(GetDlgItem, user32.dll)と序数の import 1 件(序数 5)。
// 終了コード 0 = 全部通った。
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { importNames, coveredKeys, uncovered } = await import(pathToFileURL(path.join(ROOT, 'tools/plugin-layout/import-gap.mjs')).href);

/** a PE32+ file: headers at 0, the one section ".idata" at RVA 0x1000 = file 0x200. The import table: one descriptor (user32.dll) with two thunks */
function peWithImports() {
  const buf = Buffer.alloc(0x400);
  const rawOf = (rva) => rva - 0x1000 + 0x200;
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'latin1');
  const coff = 0x84;
  buf.writeUInt16LE(0x8664, coff);
  buf.writeUInt16LE(1, coff + 2);
  buf.writeUInt16LE(240, coff + 16);
  const opt = 0x98;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeUInt32LE(16, opt + 108);
  buf.writeUInt32LE(0x1000, opt + 120);
  buf.writeUInt32LE(0x40, opt + 124);
  const sec = opt + 240;
  buf.write('.idata', sec, 'latin1');
  buf.writeUInt32LE(0x200, sec + 8);
  buf.writeUInt32LE(0x1000, sec + 12);
  buf.writeUInt32LE(0x200, sec + 16);
  buf.writeUInt32LE(0x200, sec + 20);
  const desc = rawOf(0x1000);
  buf.writeUInt32LE(0x1040, desc);
  buf.writeUInt32LE(0x1100, desc + 12);
  buf.writeUInt32LE(0x1060, desc + 16);
  const ilt = rawOf(0x1040);
  buf.writeUInt32LE(0x1080, ilt);
  buf.writeBigUInt64LE(0x8000000000000005n, ilt + 8);
  buf.writeUInt32LE(0x1080, rawOf(0x1060));
  buf.writeBigUInt64LE(0x8000000000000005n, rawOf(0x1060) + 8);
  buf.write('GetDlgItem\0', rawOf(0x1080) + 2, 'latin1');
  buf.write('USER32.dll\0', rawOf(0x1100), 'latin1');
  return buf;
}

const imports = importNames(peWithImports());
assert.deepEqual(imports, [
  { dll: 'user32.dll', api: 'GetDlgItem' },
  { dll: 'user32.dll', api: '#5' },
]);

const tableRs = 'const TABLE: &[(&str, &str, &str, &str)] = &[ ("user32.dll", "SetDlgItemTextW", "ss_imp_SetDlgItemTextW", "jmp_imp:x"), ("kernel32.dll", "TlsAlloc", "ss_imp_TlsAlloc", "x"), ];';
const ship6 = '# comment\nuser32.dll GetDlgItem ss_imp_GetDlgItem\n\nuser32.dll MessageBoxA ss_imp_MessageBoxA\n';
const covered = coveredKeys(tableRs, ship6);
assert.ok(covered.has('user32.dll\tSetDlgItemTextW'));
assert.ok(covered.has('user32.dll\tGetDlgItem'));
assert.ok(covered.has('kernel32.dll\tTlsAlloc'));
assert.equal(covered.has('user32.dll\t#comment'), false);
assert.deepEqual(uncovered(imports, covered), [{ dll: 'user32.dll', api: '#5' }]);

// The lift's lookup (imports_table.rs lookup, set_extra) compares the DLL name without case and the API name exactly, so the tool does too.
const caseCovered = coveredKeys('', 'USER32.DLL GetDlgItem ss_imp_GetDlgItem\n');
assert.ok(caseCovered.has('user32.dll\tGetDlgItem'));
assert.equal(caseCovered.has('user32.dll\tgetdlgitem'), false);
assert.deepEqual(uncovered(imports, coveredKeys('', 'user32.dll getdlgitem ss_imp_getdlgitem\n')), imports);

const notPe = Buffer.from('not a dll at all, just text padding padding padding padding padding padding padding');
assert.throws(() => importNames(notPe), /not a PE file \(no MZ\)/);

console.log('plugin-import-gap: ok');
