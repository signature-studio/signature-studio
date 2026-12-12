#!/usr/bin/env node
// tools/external-inputs/wasm-compile.mjs WASM : compiles the WASM module with V8 (WebAssembly.Module), the check that a module is accepted before it is loaded, and instantiates it once.
// V8 refuses a module that is larger than its limits (for example a table above 10,000,000 entries), which a header check does not see.
// Instantiation finds what compiling does not: a data or element segment outside its memory or table, and a start function that fails. The imports are stubs
// (each function import returns 0, each memory import is 1 page), so this checks the links of the module, not the behavior of its imports, which are not resolved here.
// Prints one line. Exit: 0 compiled and instantiated, 1 refused or unreadable, 64 usage error.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** the import object for `module`: a stub for each function import (it returns 0) and for each memory import (1 page) */
export function stubImports(module) {
  const env = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    const scope = (env[imp.module] ??= {});
    if (imp.kind === 'function') scope[imp.name] = () => 0;
    else if (imp.kind === 'memory') scope[imp.name] = new WebAssembly.Memory({ initial: 1, maximum: 65536 });
  }
  return env;
}

/** compiles `bytes` and instantiates it with the stub imports; throws when either fails. Returns the number of imports */
export async function compileAndInstantiate(bytes) {
  const module = new WebAssembly.Module(bytes);
  await WebAssembly.instantiate(module, stubImports(module));
  return WebAssembly.Module.imports(module).length;
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: wasm-compile.mjs WASM');
    process.exit(64);
  }
  try {
    const imports = await compileAndInstantiate(fs.readFileSync(file));
    console.log(`wasm-compile: ${file} compiles and instantiates with ${imports} stubbed imports`);
  } catch (e) {
    console.error(`wasm-compile: ${file}: ${e.message}`);
    process.exit(1);
  }
}
