#!/usr/bin/env node
// Issue #1599: the GetProcAddress probes of a PE DLL, read from its disassembly (objdump -d, -p, -h). It measures what the lifted code asks for
// through kernel32!GetProcAddress, so that a name the runtime does not answer is found before a run (see pm-work/findings/flex-1599-run.md).
// A probe is a call to the GetProcAddress thunk (a `jmp *slot(%rip)` to the IAT slot), or a call through the IAT slot itself (`call *slot(%rip)`).
// Its name is the ASCII literal that the nearest preceding `lea` loads into rdx, and its module is the wide literal that the `lea` before the
// nearest kernel32!GetModuleHandleW call loads into rcx. A name or a module that comes from a register or from memory is "-" (dynamic: the value is
// data read at run time). Calls through a wrapper function that is not a thunk are not counted. Usage:
//   node tools/plugin-layout/getproc-probes.mjs <file.dll>... > probes.tsv
// Output (stdout): one line per probe, "<file>\t<call site VA>\t<module>\t<name>\t<covered|gap|->". covered means a row of the runtime table
// (imports_table.rs TABLE, ship6-imports.txt; the same rule as import-gap.mjs). ss_rt_proc_lookup (ss_modules.c) is not read. A count per file goes
// to stderr. Exit code 0 on success, 1 when a file has no objdump output, 2 on a usage error.
import fs from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { coveredKeys } from './import-gap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GET_PROC = 'kernel32.dll\tGetProcAddress';
const GET_MODULE = 'kernel32.dll\tGetModuleHandleW';
const WINDOW = 8;

function objdump(args, file) {
  return execFileSync('objdump', [...args, file], { encoding: 'latin1', maxBuffer: 1 << 30 });
}

/** the IAT slots of the file's imports: "dll\tapi" -> slot VA (objdump -p prints the RVA of the slot; the disassembly uses the VA) */
export function importSlots(text) {
  const base = parseInt(/ImageBase\s+([0-9a-f]+)/.exec(text)[1], 16);
  const slots = new Map();
  let dll = null;
  for (const line of text.split('\n')) {
    const d = /^\s*DLL Name:\s*(\S+)/.exec(line);
    if (d) {
      dll = d[1].toLowerCase();
      continue;
    }
    const m = /^\t([0-9a-f]+)\s+\S+\s+[0-9a-f]+\s+(\S+)\s*$/.exec(line);
    if (m && dll !== null) slots.set(`${dll}\t${m[2]}`, base + parseInt(m[1], 16));
  }
  return slots;
}

/** the sections of the file: VA, size and file offset of each (objdump -h) */
export function sectionsOf(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\s*\d+\s+\S+\s+([0-9a-f]+)\s+([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+/.exec(line);
    if (m) out.push({ size: parseInt(m[1], 16), va: parseInt(m[2], 16), off: parseInt(m[3], 16) });
  }
  return out;
}

/** the parsed instruction: { va, mn, ops, cmt } from one line of objdump -d --no-show-raw-insn (null for another line) */
export function parseInsn(line) {
  const m = /^\s*([0-9a-f]+):\t(\S+)\s*(.*)$/.exec(line);
  if (!m) return null;
  const cmt = /#\s*0x([0-9a-f]+)/.exec(m[3]);
  return { va: parseInt(m[1], 16), mn: m[2], ops: m[3].replace(/\s*#.*$/, '').trim(), cmt: cmt ? parseInt(cmt[1], 16) : null };
}

function readAscii(data, secs, va) {
  const s = secs.find((x) => va >= x.va && va < x.va + x.size);
  if (!s) return null;
  let o = s.off + (va - s.va);
  const start = o;
  while (o < data.length && data[o] !== 0) o++;
  return data.toString('latin1', start, o);
}

function readWide(data, secs, va) {
  const s = secs.find((x) => va >= x.va && va < x.va + x.size);
  if (!s) return null;
  let o = s.off + (va - s.va);
  let out = '';
  while (o + 1 < data.length) {
    const c = data.readUInt16LE(o);
    if (c === 0) break;
    out += String.fromCharCode(c);
    o += 2;
  }
  return out;
}

/** a call to an import: a direct call to its thunk (in thunkSet), or an indirect call through its IAT slot (`call *slot(%rip)`) */
function callsImport(i, thunkSet, slot) {
  if (i.mn !== 'call') return false;
  const direct = /^(?:0x)?([0-9a-f]+)(?:\s+<.*>)?$/.exec(i.ops);
  if (direct) return thunkSet.has(parseInt(direct[1], 16));
  return i.ops.startsWith('*') && i.ops.includes('(%rip)') && i.cmt !== null && i.cmt === slot;
}

/** an instruction that reads its last operand and does not write it (cmp, test, bt, (u)comis*): the backward scan for a register's literal passes over it */
const READS_ONLY = /^(?:cmp|test|bt)[bwlq]?$|^v?u?comis[sd]$/;

/** the probes of one disassembly listing: [{ site, module, name }]. `read` gives { ascii(va), wide(va) } for the literals (null for a value outside the file) */
export function probesIn(listing, slots, read) {
  const getProc = slots.get(GET_PROC);
  const getModule = slots.get(GET_MODULE);
  const thunks = new Map();
  for (const line of listing.split('\n')) {
    const i = parseInsn(line);
    if (i && i.mn === 'jmp' && i.ops.startsWith('*') && i.cmt !== null) thunks.set(i.va, i.cmt);
  }
  const procThunks = new Set([...thunks].filter(([, s]) => s === getProc).map(([va]) => va));
  const moduleThunks = new Set([...thunks].filter(([, s]) => s === getModule).map(([va]) => va));

  const probes = [];
  const hist = [];
  const ripLea = (i, reg) => i.mn === 'lea' && i.ops.endsWith(`,%${reg}`) && i.ops.includes('(%rip)') && i.cmt !== null;
  for (const line of listing.split('\n')) {
    const i = parseInsn(line);
    if (!i) continue;
    if (callsImport(i, procThunks, getProc)) {
      let name = null;
      let module = null;
      for (let k = hist.length - 1; k >= 0 && hist.length - k <= WINDOW; k--) {
        const p = hist[k];
        if (p.mn === 'call' || p.mn === 'ret') break;
        if (READS_ONLY.test(p.mn)) continue;
        if (p.ops.endsWith(',%rdx') || p.ops.endsWith(',%edx')) {
          name = ripLea(p, 'rdx') ? read.ascii(p.cmt) : null;
          break;
        }
      }
      for (let k = hist.length - 1; k >= 0 && hist.length - k <= WINDOW; k--) {
        const p = hist[k];
        if (callsImport(p, moduleThunks, getModule)) {
          for (let j = k - 1; j >= 0 && k - j <= WINDOW; j--) {
            const q = hist[j];
            if (q.mn === 'call' || q.mn === 'ret') break;
            if (READS_ONLY.test(q.mn)) continue;
            if (q.ops.endsWith(',%rcx') || q.ops.endsWith(',%ecx')) {
              module = ripLea(q, 'rcx') ? read.wide(q.cmt) : null;
              break;
            }
          }
          break;
        }
      }
      probes.push({ site: i.va, module: module === null ? null : module.toLowerCase(), name });
    }
    hist.push(i);
    if (hist.length > 4 * WINDOW) hist.splice(0, hist.length - 2 * WINDOW);
  }
  return probes;
}

/** the probes of one file: { probes: [{ site, module, name }], note } with null for a dynamic value */
export function probesOf(file, data) {
  const text = objdump(['-p'], file);
  const slots = importSlots(text);
  if (slots.get(GET_PROC) === undefined) return { probes: [], note: 'no kernel32!GetProcAddress import' };
  const secs = sectionsOf(objdump(['-h'], file));
  const listing = objdump(['-d', '--no-show-raw-insn'], file);
  const read = { ascii: (va) => readAscii(data, secs, va), wide: (va) => readWide(data, secs, va) };
  return { probes: probesIn(listing, slots, read), note: '' };
}

function main(args) {
  if (args.length === 0) {
    process.stderr.write('usage: node tools/plugin-layout/getproc-probes.mjs <file.dll>...\n');
    return 2;
  }
  const covered = coveredKeys(
    fs.readFileSync(join(root, 'lift', 'crates', 'ss-wasmgen', 'src', 'imports_table.rs'), 'utf8'),
    fs.readFileSync(join(root, 'lift', 'harness', 'seeds', 'ship6-imports.txt'), 'utf8'),
  );
  let status = 0;
  for (const file of args) {
    let result;
    try {
      result = probesOf(file, fs.readFileSync(file));
    } catch (err) {
      process.stderr.write(`${file}: ${err.message}\n`);
      status = 1;
      continue;
    }
    const gaps = result.probes.filter((p) => p.module !== null && p.name !== null && !covered.has(`${p.module}\t${p.name}`)).length;
    process.stderr.write(`${path.basename(file)}: ${result.probes.length} GetProcAddress probes, ${gaps} literal without a row${result.note ? ` (${result.note})` : ''}\n`);
    for (const p of result.probes) {
      const lit = p.module !== null && p.name !== null;
      const state = !lit ? '-' : covered.has(`${p.module}\t${p.name}`) ? 'covered' : 'gap';
      process.stdout.write(`${file}\t0x${p.site.toString(16)}\t${p.module ?? '-'}\t${p.name ?? '-'}\t${state}\n`);
    }
  }
  return status;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
