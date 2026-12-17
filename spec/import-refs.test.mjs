#!/usr/bin/env node
// spec/import-refs.test.mjs : tools/plugin-layout/import-refs.mjs(objdump の逆アセンブルから、runtime の行が無い import のコード上の参照を数える)を確かめる。
// 解析は合成の逆アセンブル文字列で確かめる。実物の FLEX_x64.dll・engine_x64.dll・engineV2_x64.dll（lift/out-app/host-extra/ にある場合だけ）は、
// 行の無い import の件数（23・90・92）と、参照が無いもの（none）の件数を確かめる。終了コード 0 = 全部通った。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { refsIn, classOf, refsOf } = await import(pathToFileURL(path.join(ROOT, 'tools/plugin-layout/import-refs.mjs')).href);

const slots = new Map([
  [0x403000, 'kernel32.dll\tA'],
  [0x403010, 'user32.dll\tB'],
  [0x403020, 'gdi32.dll\tC'],
  [0x403030, 'ole32.dll\tD'],
]);

const listing = [
  '0000000000401000 <.text>:',
  '  401000:\tjmp    *0x2ffa(%rip)        # 0x403000 <kernel32.dll!A>',
  '  401006:\tcall   *0x2ff4(%rip)        # 0x403010 <B>',
  '  40100c:\tcall   401000 <A>',
  '  401011:\tmov    0x2fe8(%rip),%rax        # 0x403020 <C>',
  '  401018:\tjmp    401000 <A>',
  '  40101d:\tret',
].join('\n');

{
  const refs = refsIn(listing, slots);
  assert.deepEqual(refs.get('kernel32.dll\tA'), { calls: 2, reads: 0 }, 'a call to the thunk and a tail jump to it are calls; the thunk is no reference');
  assert.deepEqual(refs.get('user32.dll\tB'), { calls: 1, reads: 0 }, 'a call through the slot is a call');
  assert.deepEqual(refs.get('gdi32.dll\tC'), { calls: 0, reads: 1 }, 'a read of the slot (the value is taken) is a read');
  assert.deepEqual(refs.get('ole32.dll\tD'), { calls: 0, reads: 0 }, 'a slot that no code names has no reference');
}

{
  assert.equal(classOf({ calls: 3, reads: 1 }), 'call');
  assert.equal(classOf({ calls: 0, reads: 1 }), 'read');
  assert.equal(classOf({ calls: 0, reads: 0 }), 'none');
}

{
  const other = '  401000:\tcall   *0x2ff4(%rip)        # 0x409999 <X>';
  const refs = refsIn(other, slots);
  for (const r of refs.values()) assert.deepEqual(r, { calls: 0, reads: 0 }, 'a slot outside the gap is not counted');
}

{
  const dir = path.join(ROOT, 'lift', 'out-app', 'host-extra', 'plugins', 'Plugins', 'Fruity', 'Generators', 'FLEX');
  const files = ['FLEX_x64.dll', 'engine_x64.dll', 'engineV2_x64.dll'].map((f) => path.join(dir, f));
  if (files.every((f) => fs.existsSync(f))) {
    const want = { 'FLEX_x64.dll': [23, 9, 0], 'engine_x64.dll': [90, 1, 2], 'engineV2_x64.dll': [92, 1, 2] };
    for (const f of files) {
      const name = path.basename(f);
      const rows = refsOf(f, fs.readFileSync(f));
      const [gap, none, unknown] = want[name];
      assert.equal(rows.length, gap, `${name}: the gap (import-gap.mjs) is ${gap} imports`);
      assert.equal(rows.filter((r) => r.class === 'none').length, none, `${name}: the imports with no reference`);
      assert.equal(rows.filter((r) => r.class === 'unknown').length, unknown, `${name}: the ordinal imports (no slot name)`);
    }
  } else {
    console.log('import-refs: the FLEX DLLs are not in lift/out-app/host-extra (the live check is skipped)');
  }
}

console.log('import-refs: ok');
