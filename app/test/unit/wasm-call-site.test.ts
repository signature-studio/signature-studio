// Issue #3246: the call site of a wasm frame (scripts/lib/wasm-call-site.mjs), on small wasm modules built by hand.
import { describe, expect, it } from 'vitest';
import { parseWasmFrame, resolveCallSite } from '../../scripts/lib/wasm-call-site.mjs';

const u32 = (n: number): number[] => {
  const o: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    o.push(b);
  } while (n);
  return o;
};
const str = (s: string): number[] => [...u32(s.length), ...Buffer.from(s)];

/**
 * A module with one type (() -> ()), a function import env.<name> for each of `imports`, a funcref table, and one local function for each of `bodies`
 * (its instructions, after an empty locals list). With `tag`, it also has one exception tag of that type, as section 13 before the code.
 * Returns the bytes and the byte offset of the first instruction of each local function.
 */
function buildModule(
  imports: string[],
  bodies: number[][],
  tag = false,
): { bytes: Buffer<ArrayBuffer>; bodyAt: number[] } {
  const typeSec = [1, 4, 1, 0x60, 0, 0];
  const impContent = [...u32(imports.length), ...imports.flatMap((f) => [...str('env'), ...str(f), 0, 0])];
  const impSec = [2, ...u32(impContent.length), ...impContent];
  const funcContent = [...u32(bodies.length), ...bodies.map(() => 0)];
  const funcSec = [3, ...u32(funcContent.length), ...funcContent];
  const tableSec = [4, 4, 1, 0x70, 0, 1];
  const tagSec = tag ? [13, 3, 1, 0, 0] : [];
  const code: number[] = u32(bodies.length);
  const firstAt: number[] = [];
  for (const body of bodies) {
    const sized = [0, ...body, 0x0b];
    const start = code.length;
    code.push(...u32(sized.length), ...sized);
    firstAt.push(start + u32(sized.length).length + 1);
  }
  const bytes = Buffer.from([
    0,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...typeSec,
    ...impSec,
    ...funcSec,
    ...tableSec,
    ...tagSec,
    10,
    ...u32(code.length),
    ...code,
  ]);
  const codeStart = bytes.length - code.length;
  return { bytes, bodyAt: firstAt.map((at) => codeStart + at) };
}

// functions 0 and 1 are imports; local function 2 calls env.g3_wait, env.g3_sleep and local function 3; function 3 does i32.const 0; call_indirect
const { bytes, bodyAt } = buildModule(
  ['g3_wait', 'g3_sleep'],
  [
    [0x10, 0x00, 0x10, 0x01, 0x10, 0x03],
    [0x41, 0x00, 0x11, 0x00, 0x00],
  ],
);

describe('parseWasmFrame (the frame text of a direct entry)', () => {
  it('reads the index and the offset of a wasm frame, with or without its `at`', () => {
    expect(parseWasmFrame('at wasm-function[812]:0x3a4f')).toEqual({ index: 812, offset: 0x3a4f });
    expect(parseWasmFrame('    at wasm-function[812]:0x3a4f')).toEqual({ index: 812, offset: 0x3a4f });
    expect(parseWasmFrame('wasm-function[7]:0x10')).toEqual({ index: 7, offset: 0x10 });
  });

  it('gives undefined for text that is not a wasm frame', () => {
    expect(parseWasmFrame('at ss_g3_mouse (wasm://wasm/9f2c1d:wasm-function[7]:0x10)')).toBeUndefined();
    expect(parseWasmFrame('at f (/assets/app.js:10:5)')).toBeUndefined();
    expect(parseWasmFrame('at wasm-function[812]')).toBeUndefined();
    expect(parseWasmFrame('at wasm-function[812]:3a4f')).toBeUndefined();
    expect(parseWasmFrame('at wasm-function[812]:0x3a4f extra')).toBeUndefined();
    expect(parseWasmFrame('')).toBeUndefined();
    expect(parseWasmFrame(812)).toBeUndefined();
  });
});

describe('resolveCallSite', () => {
  it('builds a valid wasm module, so the cases below test real call sites', () => {
    expect(WebAssembly.validate(bytes)).toBe(true);
  });

  it('names the import that a call invokes, by its module and field', () => {
    expect(resolveCallSite(bytes, bodyAt[0])).toEqual({ kind: 'import', module: 'env', field: 'g3_wait' });
    expect(resolveCallSite(bytes, bodyAt[0] + 2)).toEqual({ kind: 'import', module: 'env', field: 'g3_sleep' });
  });

  it('gives the index of a call to a local function, counting the imports first', () => {
    expect(resolveCallSite(bytes, bodyAt[0] + 4)).toEqual({ kind: 'local', index: 3 });
  });

  it('gives the opcode of any other instruction, without naming a target', () => {
    expect(resolveCallSite(bytes, bodyAt[1])).toEqual({ kind: 'other', opcode: 0x41 });
    expect(resolveCallSite(bytes, bodyAt[1] + 2)).toEqual({ kind: 'other', opcode: 0x11 });
  });

  it('resolves the position that V8 prints for a frame', () => {
    const { offset } = parseWasmFrame(`    at wasm-function[2]:0x${bodyAt[0].toString(16)}`) as { offset: number };
    expect(resolveCallSite(bytes, offset)).toEqual({ kind: 'import', module: 'env', field: 'g3_wait' });
  });

  it('refuses an offset that is not inside a function body', () => {
    for (const offset of [0, bodyAt[0] - 1, bytes.length, -1, 1.5]) {
      expect(() => resolveCallSite(bytes, offset)).toThrow(RangeError);
    }
  });

  it('refuses a call to a function that the module does not define', () => {
    const bad = buildModule(['g3_wait'], [[0x10, 0x05]]);
    expect(() => resolveCallSite(bad.bytes, bad.bodyAt[0])).toThrow(/names function 5, but the module has 2/);
  });

  it('refuses bytes that are not a wasm module', () => {
    expect(() => resolveCallSite(Buffer.from('not wasm at all'), 8)).toThrow(/not a WebAssembly module/);
    expect(() => resolveCallSite('not bytes' as unknown as Uint8Array, 8)).toThrow(TypeError);
  });

  it('refuses a module whose section runs past the end', () => {
    expect(() => resolveCallSite(bytes.subarray(0, bytes.length - 1), bodyAt[0])).toThrow(/runs past the end/);
  });

  it('skips a tag section (id 13), which a valid module may have', () => {
    const tagged = buildModule(['g3_wait'], [[0x10, 0x00]], true);
    expect(WebAssembly.validate(tagged.bytes)).toBe(true);
    expect(resolveCallSite(tagged.bytes, tagged.bodyAt[0])).toEqual({
      kind: 'import',
      module: 'env',
      field: 'g3_wait',
    });
  });

  it('refuses a module with a section id that wasm does not define', () => {
    const extra = Buffer.concat([bytes, Buffer.from([14, 0])]);
    expect(() => resolveCallSite(extra, bodyAt[0])).toThrow(/unknown section id 14/);
  });
});
