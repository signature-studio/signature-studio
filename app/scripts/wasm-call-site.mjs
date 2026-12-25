// Prints the call site of a wasm frame in a wasm module, as one line of JSON (Issue #3246; the reader is scripts/lib/wasm-call-site.mjs).
//
//   node app/scripts/wasm-call-site.mjs <wasm file> '<frame>'
//
// <frame> is the text V8 prints for a wasm frame, e.g. `at wasm-function[812]:0x3a4f`. A frame that cannot be read or a call site that cannot be resolved is reported on stderr with exit code 1.

import fs from 'node:fs';
import { parseWasmFrame, resolveCallSite } from './lib/wasm-call-site.mjs';

const USAGE = "usage: node app/scripts/wasm-call-site.mjs <wasm file> '<frame>'";

const [file, frame, ...extra] = process.argv.slice(2);
if (!file || !frame || extra.length > 0) {
  console.error(USAGE);
  process.exit(2);
}
const position = parseWasmFrame(frame);
if (!position) {
  console.error(`not a wasm frame: ${frame}`);
  process.exit(2);
}
try {
  console.log(JSON.stringify(resolveCallSite(fs.readFileSync(file), position.offset)));
} catch (e) {
  console.error(`wasm-call-site: ${e.message}`);
  process.exit(1);
}
