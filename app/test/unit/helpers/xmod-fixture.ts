// Fixtures shared by the xmod tests (Issue #2201): a plugin with a real pure-Wasm module, the engine instance that loads it, and a worker's loader over one plugin file.
import { installXmod, XmodLoader } from '../../../src/engine/xmod.ts';
import type { LazyFileSource } from '../../../src/engine/lazy-file.ts';

export const u32 = (n: number): number[] => {
  const out = [];
  do {
    const b = n & 127;
    n >>>= 7;
    out.push(b | (n ? 128 : 0));
  } while (n);
  return out;
};
export const str = (s: string): number[] => [...u32(s.length), ...new TextEncoder().encode(s)];
export const section = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];
export const dispatchState = () => ({
  ss_xmod_pages: new WebAssembly.Memory({ initial: 1, maximum: 1 }),
  ss_xmod_count: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
  ss_xmod_unindexed: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
});

export function engineFixture(hostCallback: string): WebAssembly.Module {
  return new WebAssembly.Module(
    new Uint8Array([
      0,
      97,
      115,
      109,
      1,
      0,
      0,
      0,
      ...section(1, [3, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
      ...section(2, [
        2,
        ...str('env'),
        ...str('ss_xmod_table'),
        1,
        0x70,
        0,
        ...u32(512),
        ...str('env'),
        ...str(hostCallback),
        0,
        1,
      ]),
      ...section(3, [2, 0, 1]),
      ...section(7, [2, ...str('call_xmod'), 0, 1, ...str('cb'), 0, 2]),
      // call_xmod(va, cp, slot): call_indirect with the xmod_call type (2) in table 0.
      ...section(10, [2, 11, 0, 0x20, 0, 0x20, 1, 0x20, 2, 0x11, 2, 0, 0x0b, 6, 0, 0x20, 0, 0x10, 0, 0x0b]),
    ]),
  );
}

/** Separate-plugin fixture exporting pure-Wasm `xmod_call(va: i32, cp: i32) -> i32`: matches `targetVa`, calls `c.cb(cp)` and returns 1, else returns 0. */
export function xmodPluginFixture(targetVa: number): Uint8Array<ArrayBuffer> {
  const s32 = (v: number): number[] => {
    const out: number[] = [];
    for (;;) {
      const b = v & 127;
      v >>= 7;
      if ((v === 0 && !(b & 64)) || (v === -1 && b & 64)) {
        out.push(b);
        return out;
      }
      out.push(b | 128);
    }
  };
  const body = [
    0,
    0x20,
    0x00, // local.get 0 (va)
    0x41,
    ...s32(targetVa), // i32.const targetVa
    0x46, // i32.eq
    0x04,
    0x40, // if
    0x20,
    0x01, //   local.get 1 (cp)
    0x10,
    0x00, //   call 0 (c.cb)
    0x41,
    0x01, //   i32.const 1
    0x0f, //   return
    0x0b, // end
    0x41,
    0x00, // i32.const 0
    0x0b, // end
  ];
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [2, 0x60, 1, 0x7f, 0, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...section(2, [1, ...str('c'), ...str('cb'), 0, 0]),
    ...section(3, [1, 1]),
    ...section(7, [1, ...str('xmod_call'), 0, 1]),
    ...section(10, [1, ...u32(body.length), ...body]),
  ]);
}

/** A worker's loader over one plugin file, with its own engine instance whose host imports are `host`. */
export function engineWorker(
  mod: WebAssembly.Module,
  files: LazyFileSource[],
  memory: WebAssembly.Memory,
  opts: { syncSab?: SharedArrayBuffer; owner?: number; host?: Record<string, (cp: number) => void> } = {},
): { loader: XmodLoader; inst: () => WebAssembly.Instance } {
  let inst: WebAssembly.Instance | null = null;
  const state = dispatchState();
  const loader = new XmodLoader(
    '/data',
    files,
    () => inst && { ...inst.exports, ...state },
    () => memory,
    opts.syncSab,
    [],
    opts.owner,
  );
  const imp: WebAssembly.Imports = { env: { cb_host: () => {}, ...opts.host } };
  installXmod(imp, WebAssembly.Module.imports(mod), loader);
  inst = new WebAssembly.Instance(mod, imp);
  return { loader, inst: () => inst! };
}
