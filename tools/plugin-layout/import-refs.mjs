#!/usr/bin/env node
// Issue #1599: the code references of the imports that the lift has no row for (the gap of import-gap.mjs), read from the disassembly
// (objdump -d, -p, -h, as getproc-probes.mjs does). A reference is an instruction whose RIP-relative operand is the import's IAT slot:
// a call through the slot (`call *slot(%rip)`), a call or a jump to its thunk (the `jmp *slot(%rip)` of the slot), or any other read of
// the slot (`mov`, `lea`: the value is taken and called later). An import with no reference in the file's code is called by no code of
// that file: the lifted code reaches it only through GetProcAddress by name (getproc-probes.mjs) or not at all. Usage:
//   node tools/plugin-layout/import-refs.mjs <file.dll>... > import-refs.tsv
// Output (stdout): one line per gap import, "<file>\t<dll>\t<API>\t<calls>\t<reads>\t<class>". class: call (a call site exists), read (the
// slot is only read), none (no reference), unknown (the import table has no slot for the name, e.g. an ordinal). A count per file goes to
// stderr. Exit code 0 on success, 1 when a file is not a PE or objdump fails, 2 on a usage error.
import fs from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { coveredKeys, importNames, uncovered } from './import-gap.mjs';
import { importSlots, parseInsn } from './getproc-probes.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function objdump(args, file) {
  return execFileSync('objdump', [...args, file], { encoding: 'latin1', maxBuffer: 1 << 30 });
}

/** the references of a listing to the slots: slots is Map(slot VA -> "dll\tapi"); the result is Map("dll\tapi" -> { calls, reads }) */
export function refsIn(listing, slots) {
  const insns = [];
  for (const line of listing.split('\n')) {
    const i = parseInsn(line);
    if (i) insns.push(i);
  }
  const isSlotOperand = (i) => i.cmt !== null && slots.has(i.cmt) && i.ops.includes('(%rip)');
  const thunks = new Map();
  for (const i of insns) {
    if (i.mn === 'jmp' && i.ops.startsWith('*') && isSlotOperand(i)) thunks.set(i.va, i.cmt);
  }
  const refs = new Map([...slots.values()].map((key) => [key, { calls: 0, reads: 0 }]));
  for (const i of insns) {
    if (i.mn === 'jmp' && i.ops.startsWith('*') && isSlotOperand(i)) continue;
    if (isSlotOperand(i)) {
      const r = refs.get(slots.get(i.cmt));
      if (i.mn === 'call' && i.ops.startsWith('*')) r.calls++;
      else r.reads++;
      continue;
    }
    if (i.mn !== 'call' && i.mn !== 'jmp') continue;
    const direct = /^(?:0x)?([0-9a-f]+)(?:\s+<.*>)?$/.exec(i.ops);
    if (direct && thunks.has(parseInt(direct[1], 16))) refs.get(slots.get(thunks.get(parseInt(direct[1], 16)))).calls++;
  }
  return refs;
}

export function classOf({ calls, reads }) {
  if (calls > 0) return 'call';
  return reads > 0 ? 'read' : 'none';
}

/** the gap imports of one file with their references: [{ key, calls, reads, class }] */
export function refsOf(file, data) {
  const gap = uncovered(importNames(data), coveredKeys(
    fs.readFileSync(join(root, 'lift', 'crates', 'ss-wasmgen', 'src', 'imports_table.rs'), 'utf8'),
    fs.readFileSync(join(root, 'lift', 'harness', 'seeds', 'ship6-imports.txt'), 'utf8'),
  )).map((g) => `${g.dll}\t${g.api}`);
  const slots = importSlots(objdump(['-p'], file));
  const known = new Map();
  const unknown = [];
  for (const key of new Set(gap)) {
    if (slots.has(key)) known.set(slots.get(key), key);
    else unknown.push(key);
  }
  const refs = refsIn(objdump(['-d', '--no-show-raw-insn'], file), known);
  const out = [];
  for (const key of gap) {
    if (unknown.includes(key)) out.push({ key, calls: 0, reads: 0, class: 'unknown' });
    else {
      const r = refs.get(key);
      out.push({ key, calls: r.calls, reads: r.reads, class: classOf(r) });
    }
  }
  return out;
}

function main(args) {
  if (args.length === 0) {
    process.stderr.write('usage: node tools/plugin-layout/import-refs.mjs <file.dll>...\n');
    return 2;
  }
  let status = 0;
  for (const file of args) {
    let rows;
    try {
      rows = refsOf(file, fs.readFileSync(file));
    } catch (err) {
      process.stderr.write(`${file}: ${err.message}\n`);
      status = 1;
      continue;
    }
    const count = (c) => rows.filter((r) => r.class === c).length;
    process.stderr.write(
      `${path.basename(file)}: ${rows.length} gap imports: ${count('call')} call, ${count('read')} read, ${count('none')} none, ${count('unknown')} unknown\n`,
    );
    for (const r of rows) process.stdout.write(`${file}\t${r.key}\t${r.calls}\t${r.reads}\t${r.class}\n`);
  }
  return status;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
