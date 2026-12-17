#!/usr/bin/env node
// Issue #1599: the imports of a plugin DLL that the lift has no row for. A call through such an import has no runtime function (the runtime
// stops it with "import X is not modeled", ss_import_stop). The list is the set of the DLL's calls the runtime cannot answer; it does not by
// itself name the call that stops the engine (the stop on HEAD is "indirect call to 0", see pm-work/findings/flex-1599-run.md). Usage:
//   node tools/plugin-layout/import-gap.mjs <file.dll>... > import-gap.tsv
// The imports are read from the PE import directory (PE32 and PE32+). A row is covered when the runtime answers it: a TABLE row of
// lift/crates/ss-wasmgen/src/imports_table.rs, or a row of lift/harness/seeds/ship6-imports.txt (the --extra-imports list of the plugin
// modules, plugins.rs EXTRA_IMPORTS). Output (stdout): one line per uncovered import, "<file>\t<dll>\t<API>" (an ordinal is "#<n>").
// A count per file goes to stderr. Exit code 0 on success, 1 when a file is not a PE, 2 on a usage error.
import fs from 'node:fs';
import path from 'node:path';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function readCString(data, off) {
  let end = off;
  while (end < data.length && data[end] !== 0) end++;
  return data.toString('latin1', off, end);
}

/** the (dll, API) pairs of a PE file's import directory, dll in lower case; throws an Error for a file that is not a PE */
export function importNames(data) {
  if (data.length < 0x40 || data.readUInt16LE(0) !== 0x5a4d) throw new Error('not a PE file (no MZ)');
  const e = data.readUInt32LE(0x3c);
  if (data.toString('latin1', e, e + 4) !== 'PE\0\0') throw new Error('not a PE file (no PE signature)');
  const nSections = data.readUInt16LE(e + 6);
  const optSize = data.readUInt16LE(e + 20);
  const opt = e + 24;
  const magic = data.readUInt16LE(opt);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('not a PE file (no optional header magic)');
  const pe64 = magic === 0x20b;
  const importRva = data.readUInt32LE(opt + (pe64 ? 112 : 96) + 8);
  const sections = [];
  for (let i = 0; i < nSections; i++) {
    const p = opt + optSize + i * 40;
    sections.push({ vsize: data.readUInt32LE(p + 8), va: data.readUInt32LE(p + 12), rawsize: data.readUInt32LE(p + 16), raw: data.readUInt32LE(p + 20) });
  }
  const off = (rva) => {
    for (const s of sections) if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawsize)) return rva - s.va + s.raw;
    throw new Error(`rva ${rva.toString(16)} is in no section`);
  };
  const out = [];
  if (importRva === 0) return out;
  for (let d = off(importRva); ; d += 20) {
    const ilt = data.readUInt32LE(d);
    const nameRva = data.readUInt32LE(d + 12);
    const iat = data.readUInt32LE(d + 16);
    if (ilt === 0 && nameRva === 0 && iat === 0) break;
    const dll = readCString(data, off(nameRva)).toLowerCase();
    const thunks = ilt !== 0 ? ilt : iat;
    const step = pe64 ? 8 : 4;
    for (let t = off(thunks); ; t += step) {
      const lo = data.readUInt32LE(t);
      const hi = pe64 ? data.readUInt32LE(t + 4) : 0;
      if (lo === 0 && hi === 0) break;
      const byOrdinal = pe64 ? (hi & 0x80000000) !== 0 : (lo & 0x80000000) !== 0;
      out.push({ dll, api: byOrdinal ? `#${lo & 0xffff}` : readCString(data, off(lo) + 2) });
    }
  }
  return out;
}

/** the covered (dll, API) keys: the TABLE rows of imports_table.rs and the rows of ship6-imports.txt */
export function coveredKeys(tableRs, ship6) {
  const keys = new Set();
  for (const m of tableRs.matchAll(/"([\w.-]+\.dll)",\s*"([^"]+)",\s*"(ss_imp_[^"]+)"/g)) keys.add(`${m[1].toLowerCase()}\t${m[2]}`);
  for (const line of ship6.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const f = line.trim().split(/\s+/);
    if (f.length >= 3) keys.add(`${f[0].toLowerCase()}\t${f[1]}`);
  }
  return keys;
}

/** the imports of a PE that no covered key answers */
export function uncovered(imports, covered) {
  return imports.filter((i) => !covered.has(`${i.dll}\t${i.api}`));
}

function main(args) {
  if (args.length === 0) {
    process.stderr.write('usage: node tools/plugin-layout/import-gap.mjs <file.dll>...\n');
    return 2;
  }
  const covered = coveredKeys(
    fs.readFileSync(join(root, 'lift', 'crates', 'ss-wasmgen', 'src', 'imports_table.rs'), 'utf8'),
    fs.readFileSync(join(root, 'lift', 'harness', 'seeds', 'ship6-imports.txt'), 'utf8'),
  );
  let status = 0;
  for (const file of args) {
    let gap;
    try {
      const names = importNames(fs.readFileSync(file));
      gap = uncovered(names, covered);
      process.stderr.write(`${path.basename(file)}: ${names.length} imports, ${gap.length} without a row\n`);
    } catch (err) {
      process.stderr.write(`${file}: ${err.message}\n`);
      status = 1;
      continue;
    }
    for (const g of gap) process.stdout.write(`${file}\t${g.dll}\t${g.api}\n`);
  }
  return status;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
