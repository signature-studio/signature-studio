#!/usr/bin/env node
// spec/getproc-probes.test.mjs : tools/plugin-layout/getproc-probes.mjs(objdump の出力から GetProcAddress の呼び出しを読む)を確かめる。
// 文字列の解析は合成の入力で確かめる。実物の FLEX_x64.dll（lift/out-app/host-extra/ にある場合だけ）は、計測した 12 件と SetThreadPreferredUILanguages の gap を確かめる。
// 終了コード 0 = 全部通った。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { importSlots, sectionsOf, parseInsn, probesIn, probesOf } = await import(
  pathToFileURL(path.join(ROOT, 'tools/plugin-layout/getproc-probes.mjs')).href
);

const headers = [
  'ImageBase\t\t0000000000400000',
  '',
  'DLL Name: kernel32.dll',
  '\tvma:     Ordinal  Hint  Member-Name  Bound-To',
  '\t0045de10  <none>  0000  GetModuleHandleW',
  '\t0045e008  <none>  0000  GetProcAddress',
  '',
  'DLL Name: user32.dll',
  '\t0045e100  <none>  0000  GetDlgItem',
].join('\n');

const slots = importSlots(headers);
assert.equal(slots.get('kernel32.dll\tGetModuleHandleW'), 0x85de10, 'the slot VA is the RVA plus ImageBase');
assert.equal(slots.get('kernel32.dll\tGetProcAddress'), 0x85e008);
assert.equal(slots.get('user32.dll\tGetDlgItem'), 0x85e100, 'a name in the second DLL block is read under its DLL');

const secs = sectionsOf('  0 .text         003f6398  0000000000401000  0000000000401000  00000400  2**4\n                  CONTENTS, ALLOC, LOAD, READONLY, CODE\n');
assert.deepEqual(secs, [{ size: 0x3f6398, va: 0x401000, off: 0x400 }]);

const jmp = parseInsn('  406fe0:\tjmp    *0x456e3a(%rip)        # 0x85de10');
assert.equal(jmp.va, 0x406fe0);
assert.equal(jmp.mn, 'jmp');
assert.equal(jmp.cmt, 0x85de10, 'the comment of a rip-relative operand is the slot');
const lea = parseInsn('  409882:\tlea    0x10f(%rip),%rdx        # 0x409882');
assert.equal(lea.ops, '0x10f(%rip),%rdx');
assert.equal(lea.cmt, 0x409882);
assert.equal(parseInsn('Disassembly of section .text:'), null, 'a line that is not an instruction is not read');

const literals = {
  ascii: (va) => ({ 0x402000: 'SetThreadPreferredUILanguages', 0x402100: 'Other' })[va] ?? null,
  wide: (va) => ({ 0x403000: 'KERNEL32.dll' })[va] ?? null,
};
const synthetic = [
  '  401000:\tlea    0x1000(%rip),%rcx        # 0x403000',
  '  401007:\tcall   *0x1ffb(%rip)        # 0x85de10',
  '  40100d:\tlea    0x2000(%rip),%rdx        # 0x402000',
  '  401014:\tcall   *0x1fee(%rip)        # 0x85e008',
  '  40101a:\tlea    0x2100(%rip),%rdx        # 0x402100',
  '  401021:\tcall   0x401028',
  '  401028:\tjmp    *0x1fd2(%rip)        # 0x85e008',
  '  401030:\tlea    0x2100(%rip),%rdx        # 0x402100',
  '  401037:\tcall   *0x1fc4(%rip)        # 0x85e100',
  '  40103e:\tlea    0x2100(%rip),%rdx        # 0x402100',
  '  401045:\tcall   401028 <thunk>',
  '  40104a:\tret',
].join('\n');
const synthSlots = new Map([
  ['kernel32.dll\tGetProcAddress', 0x85e008],
  ['kernel32.dll\tGetModuleHandleW', 0x85de10],
]);
assert.deepEqual(
  probesIn(synthetic, synthSlots, literals).map((p) => [p.site, p.module, p.name]),
  [
    [0x401014, 'kernel32.dll', 'SetThreadPreferredUILanguages'],
    [0x401021, 'kernel32.dll', 'Other'],
    [0x401045, null, 'Other'],
  ],
  'a call through the IAT slot and a direct call to the thunk (with or without the 0x prefix, as objdump 2.46 prints it) are both probes; a call through another slot (0x401037) is not, and it ends the module of the calls after it (null)',
);
assert.deepEqual(
  probesIn(
    [
      '  402000:\tlea    0x2000(%rip),%rdx        # 0x402000',
      '  402007:\txor    %edx,%edx',
      '  402009:\tcall   *0x1ff5(%rip)        # 0x85e008',
      '  402010:\tret',
    ].join('\n'),
    synthSlots,
    literals,
  ).map((p) => [p.site, p.name]),
  [[0x402009, null]],
  'a 32-bit write to edx (the low half of rdx) ends the backward scan, so the earlier literal is not the name',
);
assert.deepEqual(
  probesIn(
    [
      '  402000:\tlea    0x2100(%rip),%rdx        # 0x402100',
      '  402007:\tcmp    $0x1,%rdx',
      '  40200b:\ttest   %rdx,%rdx',
      '  40200e:\tcall   *0x1ff2(%rip)        # 0x85e008',
      '  402014:\tlea    0x2000(%rip),%rdx        # 0x402000',
      '  40201b:\tmov    %rax,%rdx',
      '  40201e:\tcall   *0x1fe4(%rip)        # 0x85e008',
    ].join('\n'),
    synthSlots,
    literals,
  ).map((p) => [p.site, p.name]),
  [
    [0x40200e, 'Other'],
    [0x40201e, null],
  ],
  'cmp and test read rdx without writing it, so the scan passes over them and finds the literal; a mov that writes rdx ends the scan with no name',
);

const flex = path.join(ROOT, 'lift/out-app/host-extra/plugins/Plugins/Fruity/Generators/FLEX/FLEX_x64.dll');
if (fs.existsSync(flex)) {
  const { probes } = probesOf(flex, fs.readFileSync(flex));
  assert.equal(probes.length, 12, 'the twelve GetProcAddress calls of FLEX_x64.dll (pm-work/findings/flex-1599-run.md)');
  const set = probes.find((p) => p.name === 'SetThreadPreferredUILanguages');
  assert.ok(set, 'the probe of SetThreadPreferredUILanguages is found');
  assert.equal(set.site, 0x417bc0);
  assert.equal(set.module, 'kernel32.dll');
  assert.deepEqual(
    probes.map((p) => p.site),
    [0x409773, 0x40f519, 0x417b9e, 0x417bc0, 0x417be2, 0x4184cc, 0x41c619, 0x42124e, 0x421279, 0x44d9da, 0x74f593, 0x7e2683],
    'the twelve call sites, in file order (objdump -d output of GNU objdump 2.46)',
  );
  assert.deepEqual(
    probes.filter((p) => p.name === null).map((p) => p.site),
    [0x41c619, 0x42124e, 0x421279, 0x44d9da, 0x74f593, 0x7e2683],
    'six probes take their name from memory or a register',
  );
} else {
  console.log('getproc-probes: FLEX_x64.dll is not in lift/out-app/host-extra (the live check is skipped)');
}

console.log('getproc-probes: ok');
