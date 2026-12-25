// The call site of a wasm frame: the function that the call at the frame's byte offset invokes, read from the module's import, function, and code sections without compiling it.
// V8 prints a wasm frame as `wasm-function[<N>]:0x<H>`: N is the function index (imports first) and H the byte offset of the instruction in the module.
// Read-only diagnostics (Issue #3246); the product does not load this file.

const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const SECTION_CUSTOM = 0;
const SECTION_IMPORT = 2;
const SECTION_FUNCTION = 3;
const SECTION_CODE = 10;
const LAST_SECTION = 13; // 13 is the tag section (exception handling); the sections after 13 are not defined yet
const OP_CALL = 0x10;
const LEB_MAX_BYTES = 10;
const FRAME_RE = /^\s*(?:at\s+)?wasm-function\[(\d+)\]:0x([0-9a-fA-F]+)\s*$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** a read position in `bytes` that may not go past `limit` */
class Cursor {
  constructor(bytes, pos, limit) {
    this.bytes = bytes;
    this.pos = pos;
    this.limit = limit;
  }

  need(n) {
    if (this.limit - this.pos < n) throw new Error(`truncated wasm at byte ${this.pos}`);
  }

  byte() {
    this.need(1);
    return this.bytes[this.pos++];
  }

  // unsigned LEB128; a size or an index of a module is below 2^53, so the value is exact
  leb() {
    const start = this.pos;
    let value = 0;
    let scale = 1;
    for (let i = 0; ; i++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) return value;
      if (i + 1 === LEB_MAX_BYTES) throw new Error(`LEB128 at byte ${start} is too long`);
      scale *= 128;
    }
  }

  skip(n) {
    this.need(n);
    this.pos += n;
  }

  name() {
    const n = this.leb();
    this.need(n);
    const text = utf8.decode(this.bytes.subarray(this.pos, this.pos + n));
    this.pos += n;
    return text;
  }

  limits() {
    const flags = this.byte();
    this.leb();
    if (flags & 1) this.leb();
  }

  done() {
    if (this.pos !== this.limit)
      throw new Error(`section ends at byte ${this.limit} but its contents end at ${this.pos}`);
  }
}

/** the import section's function imports, in function index order */
function readImports(s) {
  const funcs = [];
  const count = s.leb();
  for (let i = 0; i < count; i++) {
    const module = s.name();
    const field = s.name();
    switch (s.byte()) {
      case 0: // func: type index
        s.leb();
        funcs.push({ module, field });
        break;
      case 1: // table: element type, limits
        s.byte();
        s.limits();
        break;
      case 2: // memory: limits
        s.limits();
        break;
      case 3: // global: value type, mutability
        s.byte();
        s.byte();
        break;
      case 4: // tag: attribute, type index
        s.byte();
        s.leb();
        break;
      default:
        throw new Error(`unknown import kind at byte ${s.pos - 1}`);
    }
  }
  s.done();
  return funcs;
}

/** the number of local functions: the function section gives one type index for each */
function readFunctions(s) {
  const count = s.leb();
  for (let i = 0; i < count; i++) s.leb();
  s.done();
  return count;
}

/** the instructions of each function body, as [first instruction byte, end] */
function readCode(s) {
  const count = s.leb();
  const bodies = [];
  for (let i = 0; i < count; i++) {
    const size = s.leb();
    const start = s.pos;
    s.skip(size);
    const body = new Cursor(s.bytes, start, s.pos);
    const groups = body.leb();
    for (let g = 0; g < groups; g++) {
      body.leb();
      body.byte();
    }
    bodies.push([body.pos, s.pos]);
  }
  s.done();
  return bodies;
}

/** the parts of a module that a call site needs: its function imports, its local function count, and its function bodies */
function readModule(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('wasm bytes must be a Uint8Array');
  if (bytes.length < MAGIC.length || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a WebAssembly module (version 1)');
  }
  const seen = new Set();
  let imports = [];
  let functions = 0;
  let bodies = [];
  let pos = MAGIC.length;
  while (pos < bytes.length) {
    const id = bytes[pos];
    const head = new Cursor(bytes, pos + 1, bytes.length);
    const size = head.leb();
    const start = head.pos;
    if (size > bytes.length - start) throw new Error(`section ${id} at byte ${pos} runs past the end of the module`);
    if (id > LAST_SECTION) throw new Error(`unknown section id ${id} at byte ${pos}`);
    if (id !== SECTION_CUSTOM) {
      if (seen.has(id)) throw new Error(`section ${id} appears twice`);
      seen.add(id);
    }
    const section = new Cursor(bytes, start, start + size);
    if (id === SECTION_IMPORT) imports = readImports(section);
    else if (id === SECTION_FUNCTION) functions = readFunctions(section);
    else if (id === SECTION_CODE) bodies = readCode(section);
    pos = start + size;
  }
  if (functions !== bodies.length) {
    throw new Error(`the module has ${functions} function(s) but ${bodies.length} code bodies`);
  }
  return { imports, functions, bodies };
}

/**
 * The call site at byte `offset` of the wasm module `bytes`. The byte there must be an instruction of a function body.
 * V8 frames point at instruction boundaries, and `offset` is taken to be one: a 0x10 byte inside another instruction's immediate is not detected.
 * - a call (0x10) of an import gives { kind: 'import', module, field };
 * - a call of a local function gives { kind: 'local', index }, where index is the function index (imports first, as in `wasm-function[N]`);
 * - any other instruction gives { kind: 'other', opcode }, and its target is not guessed.
 * Throws for bytes that are not a valid module, for an offset outside the function bodies, and for a call to a function the module does not define.
 */
export function resolveCallSite(bytes, offset) {
  const mod = readModule(bytes);
  const body = mod.bodies.find(([start, end]) => offset >= start && offset < end);
  if (!Number.isSafeInteger(offset) || !body) throw new RangeError(`offset ${offset} is not inside a function body`);
  const opcode = bytes[offset];
  if (opcode !== OP_CALL) return { kind: 'other', opcode };
  const index = new Cursor(bytes, offset + 1, body[1]).leb();
  const total = mod.imports.length + mod.functions;
  if (index >= total)
    throw new RangeError(`the call at byte ${offset} names function ${index}, but the module has ${total}`);
  if (index < mod.imports.length) return { kind: 'import', ...mod.imports[index] };
  return { kind: 'local', index };
}

/** `wasm-function[<N>]:0x<H>` as { index, offset }, with or without the `at` and the indentation of a stack line; undefined for any other text */
export function parseWasmFrame(frame) {
  const m = typeof frame === 'string' ? FRAME_RE.exec(frame) : null;
  if (!m) return undefined;
  const index = Number(m[1]);
  const offset = parseInt(m[2], 16);
  return Number.isSafeInteger(index) && Number.isSafeInteger(offset) ? { index, offset } : undefined;
}
