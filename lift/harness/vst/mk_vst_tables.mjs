#!/usr/bin/env node
// Direct-wasm VST3 table & import-map generator (Project Crucible M4-C — zero fe-lift, zero emcc).
// Subcommands:
//   c-imports <PE> <win32-resp.txt> <imports.txt> <ord-rows.txt> <wraps-spec> <out-c-imports.txt>
//   tables    <PE> <win32-resp.txt> <imports.txt> <host-rows.txt> <n0.tsv> <n0.wasm> <out-common.c> <out-exports.rsp> <out-realmod.c> <rmname> <rmbase>
//   verify    <merged.wasm>
import fs from 'node:fs';

function peImportNames(buf) {
  if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error('not a PE image');
  const coff = buf.readUInt32LE(0x3c) + 4;
  const sectionCount = buf.readUInt16LE(coff + 2);
  const optSize = buf.readUInt16LE(coff + 16);
  const opt = coff + 20;
  if (buf.readUInt16LE(opt) !== 0x20b) throw new Error('not a PE32+ image');
  const importVA = buf.readUInt32LE(opt + 112 + 8);
  const sections = [];
  for (let i = 0; i < sectionCount; i++) {
    const s = opt + optSize + 40 * i;
    sections.push({
      va: buf.readUInt32LE(s + 12),
      size: Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16)),
      ptr: buf.readUInt32LE(s + 20),
    });
  }
  const offsetOf = (rva) => {
    const s = sections.find((x) => rva >= x.va && rva < x.va + x.size);
    if (!s) throw new Error(`PE: RVA ${rva} is in no section`);
    return s.ptr + rva - s.va;
  };
  const cstr = (off) => buf.toString('latin1', off, buf.indexOf(0, off));
  const out = [];
  if (importVA === 0) return out;
  for (let d = offsetOf(importVA); ; d += 20) {
    const oft = buf.readUInt32LE(d);
    const nameRVA = buf.readUInt32LE(d + 12);
    const ft = buf.readUInt32LE(d + 16);
    if (nameRVA === 0 && oft === 0 && ft === 0) break;
    const dll = cstr(offsetOf(nameRVA)).toLowerCase();
    for (let k = 0; ; k++) {
      const th = buf.readBigUInt64LE(offsetOf(oft || ft) + 8 * k);
      if (th === 0n) break;
      if (th >> 63n) out.push({ dll, ordinal: Number(th & 0xffffn) });
      else out.push({ dll, api: cstr(offsetOf(Number(th & 0x7fffffffn)) + 2) });
    }
  }
  return out;
}

function readThreeCol(filePath) {
  const rows = [];
  if (!filePath || filePath === '-' || !fs.existsSync(filePath)) return rows;
  for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const t = raw.split('#')[0].trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 3) continue;
    rows.push({ dll: parts[0].toLowerCase(), api: parts[1], fn: parts[2] });
  }
  return rows;
}

function readTwoCol(filePath) {
  const rows = [];
  if (!filePath || filePath === '-' || !fs.existsSync(filePath)) return rows;
  for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const t = raw.split('#')[0].trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (parts.length !== 2) throw new Error(`${filePath}: expected "<0x VA> <name>", got ${t}`);
    rows.push({ va: BigInt(parts[0]), fn: parts[1] });
  }
  return rows;
}

function parseWraps(spec) {
  const set = new Set();
  for (const tok of spec.split(/\s+/)) {
    const m = /^(?:-Wl,)?--wrap=(.+)$/.exec(tok.trim());
    if (m) set.add(m[1]);
  }
  return set;
}

function readLebU(buf, pos) {
  let r = 0n;
  let shift = 0n;
  for (;;) {
    const b = buf[pos.i++];
    r |= BigInt(b & 0x7f) << shift;
    shift += 7n;
    if ((b & 0x80) === 0) return Number(r);
  }
}

function wasmFunctionImports(buf) {
  if (buf.length < 8 || buf.subarray(0, 4).toString('binary') !== '\0asm') throw new Error('not a wasm module');
  const pos = { i: 8 };
  const out = [];
  while (pos.i < buf.length) {
    const sid = buf[pos.i++];
    const size = readLebU(buf, pos);
    const end = pos.i + size;
    if (sid === 2) {
      const n = readLebU(buf, pos);
      for (let k = 0; k < n; k++) {
        const ml = readLebU(buf, pos);
        const mod = buf.subarray(pos.i, pos.i + ml).toString('utf8');
        pos.i += ml;
        const nl = readLebU(buf, pos);
        const name = buf.subarray(pos.i, pos.i + nl).toString('utf8');
        pos.i += nl;
        const kind = buf[pos.i++];
        if (kind === 0) {
          readLebU(buf, pos);
          out.push({ mod, name });
        } else if (kind === 1) {
          pos.i += 1;
          const fl = buf[pos.i++];
          readLebU(buf, pos);
          if (fl & 1) readLebU(buf, pos);
        } else if (kind === 2) {
          const fl = buf[pos.i++];
          readLebU(buf, pos);
          if (fl & 1) readLebU(buf, pos);
        } else if (kind === 3) {
          pos.i += 2;
        } else if (kind === 4) {
          pos.i += 1;
          readLebU(buf, pos);
        } else {
          throw new Error(`unknown wasm import kind ${kind}`);
        }
      }
      return out;
    }
    pos.i = end;
  }
  return out;
}

const cstr = (s) => JSON.stringify(s).replace(/\?/g, '\\?');

const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'c-imports') {
  const [pePath, win32Path, importsPath, ordRowsPath, wrapsSpec, outPath] = args;
  if (!outPath) {
    console.error('usage: mk_vst_tables.mjs c-imports PE WIN32_RESP IMPORTS ORD_ROWS WRAPS OUT');
    process.exit(64);
  }
  const wraps = parseWraps(wrapsSpec);
  const symOf = (fn) => (wraps.has(fn) ? `__wrap_${fn}` : fn);
  const byKey = new Map();
  for (const r of readThreeCol(win32Path)) byKey.set(`${r.dll}!${r.api}`, r.fn);
  for (const r of readThreeCol(importsPath)) byKey.set(`${r.dll}!${r.api}`, r.fn);

  const ordUnanswered = readTwoCol(ordRowsPath);
  const pe = fs.readFileSync(pePath);
  const peImps = peImportNames(pe);
  const lines = new Map();
  let ordIdx = 0;
  const seenOrd = new Set();
  for (const im of peImps) {
    if (im.ordinal !== undefined) {
      const okey = `${im.dll}!#${im.ordinal}`;
      if (seenOrd.has(okey)) continue;
      seenOrd.add(okey);
      const ans = byKey.get(okey);
      if (ans) {
        lines.set(okey, symOf(ans));
      } else if (ordIdx < ordUnanswered.length) {
        lines.set(okey, symOf(ordUnanswered[ordIdx++].fn));
      }
      continue;
    }
    const key = `${im.dll}!${im.api}`;
    const fn = byKey.get(key);
    if (fn) lines.set(key, symOf(fn));
  }
  // Also include unqualified API mappings from win32-resp + imports for fallback lookups
  for (const [k, fn] of byKey) {
    const api = k.split('!')[1];
    if (api && !api.startsWith('#') && !lines.has(api)) lines.set(api, symOf(fn));
  }
  const body = [...lines.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  fs.writeFileSync(outPath, body);
  console.error(`mk_vst_tables c-imports: ${lines.size} mappings (${wraps.size} wrapped)`);
} else if (cmd === 'tables') {
  const [pePath, win32Path, importsPath, hostRowsPath, reportPath, n0WasmPath, outCommon, outExports, outRealmod, rmName, rmBase] = args;
  if (!rmBase) {
    console.error('usage: mk_vst_tables.mjs tables PE WIN32_RESP IMPORTS HOST_ROWS N0_TSV N0_WASM OUT_COMMON OUT_EXPORTS OUT_REALMOD RMNAME RMBASE');
    process.exit(64);
  }
  const RESP_BASE = 0x7ff90000_0000n;
  const dispatch = new Map();
  const lowered = [];
  const unlowered = [];

  for (const line of fs.readFileSync(reportPath, 'utf8').split('\n')) {
    if (!line || line.startsWith('va\t')) continue;
    const f = line.split('\t');
    if (f.length < 8) continue;
    const va = BigInt(f[0].startsWith('0x') ? f[0] : '0x' + f[0]);
    const fn = `f_${va.toString(16)}`;
    if (dispatch.has(va)) continue;
    dispatch.set(va, fn);
    if (f[7] === 'ok') lowered.push({ va, fn });
    else unlowered.push({ va, fn });
  }

  // Response table: all modeled Win32 APIs + all VST3/PE import rows (deduplicated by dll + api)
  const respMap = new Map();
  for (const r of readThreeCol(win32Path)) respMap.set(`${r.dll}\0${r.api}`, r);
  for (const r of readThreeCol(importsPath)) respMap.set(`${r.dll}\0${r.api}`, r);
  // Ensure every named PE import is present
  const peImps = peImportNames(fs.readFileSync(pePath));
  const respEntries = [];
  let respVa = RESP_BASE;
  for (const r of [...respMap.values()].sort((a, b) => (a.dll !== b.dll ? (a.dll < b.dll ? -1 : 1) : a.api < b.api ? -1 : a.api > b.api ? 1 : 0))) {
    respEntries.push({ dll: r.dll, api: r.api, va: respVa, fn: r.fn });
    dispatch.set(respVa, r.fn);
    respVa += 0x10n;
  }

  for (const r of readTwoCol(hostRowsPath)) {
    if (r.va < RESP_BASE) throw new Error(`host row VA 0x${r.va.toString(16)} below RESP_BASE`);
    if (dispatch.has(r.va)) throw new Error(`duplicate host row VA 0x${r.va.toString(16)}`);
    dispatch.set(r.va, r.fn);
  }

  // Parse n0.wasm imports from module "c" to build exports.rsp for wasm-ld
  const cImports = new Set();
  for (const im of wasmFunctionImports(fs.readFileSync(n0WasmPath))) {
    if (im.mod === 'c') cImports.add(im.name);
  }
  // Always ensure core hybrid glue symbols are exported if referenced
  for (const core of ['fle_hyb_dispatch', 'fle_hyb_slice', 'fle_hyb_loop_slice', 'fle_hyb_gs_ld8', 'fle_hyb_mx']) {
    if (cImports.has(core)) cImports.add(core);
  }
  const exportLines = [...cImports]
    .sort()
    .filter((n) => n !== 'fle_mxcsr_load') // vst_hybrid.c exports fle_mxcsr_load directly via export_name
    .map((n) => `--export-if-defined=${n}\n`)
    .join('');
  fs.writeFileSync(outExports, exportLines);

  // Emit common-<name>.c
  const sortedDispatch = [...dispatch.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const unloweredSet = new Set(unlowered.map((u) => u.fn));
  const externDecls = new Set();
  for (const [, fn] of sortedDispatch) {
    if (!unloweredSet.has(fn)) externDecls.add(fn);
  }

  const out = [];
  out.push('/* Generated by lift/harness/vst/mk_vst_tables.mjs (Project Crucible M4-C, zero fe-lift). */');
  out.push('#include <stdint.h>');
  out.push('#include "fle_runtime.h"');
  out.push('#include "fle_sse.h"');
  out.push('#include "fle_dispatch.h"');
  out.push('#include "fle_modules.h"');
  out.push('');
  out.push('void fle_vst_fallback(uint64_t va);');
  for (const fn of [...externDecls].sort()) out.push(`void ${fn}(void);`);
  out.push('');
  for (const u of unlowered) out.push(`void ${u.fn}(void) { fle_vst_fallback(UINT64_C(0x${u.va.toString(16)})); }`);
  out.push('');
  out.push('const fle_fn_entry fle_dispatch_table[] = {');
  for (const [va, fn] of sortedDispatch) out.push(`    { UINT64_C(0x${va.toString(16)}), ${fn} },`);
  out.push('};');
  out.push(`const uint64_t fle_dispatch_count = ${sortedDispatch.length};`);
  out.push('');
  out.push('const fle_resp_entry fle_resp_table[] = {');
  for (const r of respEntries) out.push(`    { ${JSON.stringify(r.dll)}, ${cstr(r.api)}, UINT64_C(0x${r.va.toString(16)}), ${r.fn} },`);
  out.push('};');
  out.push(`const uint64_t fle_resp_count = ${respEntries.length};`);
  out.push('');
  fs.writeFileSync(outCommon, out.join('\n'));

  const realmod = `/* the real module of this image (fle_realmod.h) */\n#include "fle_realmod.h"\nconst fle_realmod_entry fle_realmod_table[] = {\n    { ${JSON.stringify(rmName)}, UINT64_C(${rmBase}) },\n};\nconst uint64_t fle_realmod_count = 1;\n`;
  fs.writeFileSync(outRealmod, realmod);

  console.error(
    `mk_vst_tables tables: ${lowered.length} direct-wasm, ${unlowered.length} fallback, ${respEntries.length} resp rows (${peImps.length} PE imports), ${cImports.size} c-exports`
  );
} else if (cmd === 'verify') {
  const [wasmPath] = args;
  if (!wasmPath) {
    console.error('usage: mk_vst_tables.mjs verify MERGED.wasm');
    process.exit(64);
  }
  const imps = wasmFunctionImports(fs.readFileSync(wasmPath));
  const bad = imps.filter(
    (im) =>
      im.mod === 'c' ||
      (im.mod === 'env' && (im.name.startsWith('f_') || im.name === 'emscripten_stack_alloc' || im.name.startsWith('srm1_')))
  );
  if (bad.length) {
    console.error(`mk_vst_tables verify FAILED: ${bad.length} unresolved/forbidden import(s):`);
    for (const b of bad.slice(0, 20)) console.error(`  ${b.mod}.${b.name}`);
    process.exit(1);
  }
  console.error(`mk_vst_tables verify OK: ${imps.length} clean host imports (${imps.map((x) => `${x.mod}.${x.name}`).slice(0, 8).join(', ')}${imps.length > 8 ? ', ...' : ''})`);
} else {
  console.error('usage: mk_vst_tables.mjs <c-imports|tables|verify> ...');
  process.exit(64);
}
