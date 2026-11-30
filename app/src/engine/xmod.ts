// Issue #1342 (PROVISIONAL): a real module whose code is a wasm module of its own (fe-wasmgen hybrid --separate; the plugin Fruity Balance first). The engine wasm does not hold that code: its calls into the
// module are imports env.f_<va> (the C part's dispatch table), and this file supplies them. The module imports the engine's memory, its __tls_base and its fle_imp_* functions from the engine's exports.
// It is instantiated when the guest first asks for its real module: the engine calls fle_xmod_load (lift/harness/two/main_two.c, fle_realmod_map_image) with the DLL's path, and the module's bytes are
// the lazy file <root>/<DLL stem>.wasm. The engine Worker runs the wasm synchronously, so the bytes are read in place (lazy-file.ts waits for them), and the module is compiled and instantiated in the same call.
// A DLL with no such file is left alone (fle_xmod_load returns 0). Every failure throws: the engine's call stops by the error, never with a guessed answer.
import type { LazyFileShared, LazyFileSource } from './lazy-file.ts';

export interface XmodSyncDescriptor {
  root: string;
  lazy: LazyFileShared[];
  syncSab: SharedArrayBuffer;
}

const XMOD_SYNC_WORDS = 1024;

type Fn = () => void;
type DispatchFn = (va: number, countProgress: number) => number;

const lebSize = (v: number): number => { let k = 1; for (let x = v >>> 7; x !== 0; x >>>= 7) k++; return k; };
const slebSize = (v: number): number => { let k = 0; for (;;) { const b = v & 127; v >>= 7; k++; if (v === 0 && !(b & 64)) return k; } };

/** Pure-Wasm O(1) page-indexed relay (`(va: i32, count_progress: i32) -> i32`) with zero JS frames (JSPI-safe).
 * Maps 64 KiB VA pages (`env.mem`, 32,768 u16 entries covering `0..2 GiB`) directly to `slot + 1` in `env.table`,
 * falling back to linear scan ONLY when `env.fallback > 0` (non-PE synthetic modules in tests). */
function dispatcherModule(initialSlots: number): WebAssembly.Module {
  const u32 = (v: number): number[] => { const out: number[] = []; do { const b = v & 127; v >>>= 7; out.push(b | (v ? 128 : 0)); } while (v); return out; };
  const str = (s: string): number[] => [...u32(s.length), ...Array.from(s, (c) => c.charCodeAt(0))];
  const sec = (id: number, body: number[]): number[] => [id, ...u32(body.length), ...body];
  const body = [
    1, 2, 0x7f,               // 2 i32 locals: local 2 = idx/i, local 3 = n
    0x20, 0x00,               // local.get 0 (va)
    0x41, 0x00,               // i32.const 0
    0x4e,                     // i32.ge_s ((va >>> 0) < 0x80000000)
    0x04, 0x40,               // if
    0x20, 0x00,               //   local.get 0 (va)
    0x41, 0x10,               //   i32.const 16
    0x76,                     //   i32.shr_u (page = va >>> 16)
    0x41, 0x01,               //   i32.const 1
    0x74,                     //   i32.shl (byte offset = page << 1)
    0x2f, 0x01, 0x00,         //   i32.load16_u align=1 offset=0
    0x22, 0x02,               //   local.tee 2 (slot + 1, or 0)
    0x04, 0x40,               //   if
    0x20, 0x00,               //     local.get 0 (va)
    0x20, 0x01,               //     local.get 1 (count_progress)
    0x20, 0x02,               //     local.get 2 (slot + 1)
    0x41, 0x01,               //     i32.const 1
    0x6b,                     //     i32.sub (slot)
    0x11, 0x00, 0x00,         //     call_indirect type=0 table=0
    0x04, 0x40,               //     if
    0x41, 0x01,               //       i32.const 1
    0x0f,                     //       return
    0x0b,                     //     end
    0x0b,                     //   end
    0x0b,                     // end
    0x23, 0x01,               // global.get 1 (fallback)
    0x45,                     // i32.eqz
    0x04, 0x40,               // if
    0x41, 0x00,               //   i32.const 0
    0x0f,                     //   return
    0x0b,                     // end
    0x41, 0x00,               // i32.const 0
    0x21, 0x02,               // local.set 2 (i = 0)
    0x23, 0x00,               // global.get 0 (count)
    0x21, 0x03,               // local.set 3 (n)
    0x02, 0x40,               // block $done
    0x03, 0x40,               //   loop $loop
    0x20, 0x02,               //     local.get 2 (i)
    0x20, 0x03,               //     local.get 3 (n)
    0x4f,                     //     i32.ge_u
    0x0d, 0x01,               //     br_if 1 ($done)
    0x20, 0x00,               //     local.get 0 (va)
    0x20, 0x01,               //     local.get 1 (count_progress)
    0x20, 0x02,               //     local.get 2 (i)
    0x11, 0x00, 0x00,         //     call_indirect type=0 table=0
    0x04, 0x40,               //     if
    0x41, 0x01,               //       i32.const 1
    0x0f,                     //       return
    0x0b,                     //     end
    0x20, 0x02,               //     local.get 2 (i)
    0x41, 0x01,               //     i32.const 1
    0x6a,                     //     i32.add
    0x21, 0x02,               //     local.set 2 (i)
    0x0c, 0x00,               //     br 0 ($loop)
    0x0b,                     //   end loop
    0x0b,                     // end block
    0x41, 0x00,               // i32.const 0
    0x0b,                     // end func
  ];
  return new WebAssembly.Module(new Uint8Array([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...sec(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...sec(2, [
      4,
      ...str('env'), ...str('table'), 0x01, 0x70, 0x00, ...u32(initialSlots),
      ...str('env'), ...str('mem'), 0x02, 0x01, 0x01, 0x01,
      ...str('env'), ...str('count'), 0x03, 0x7f, 0x01,
      ...str('env'), ...str('fallback'), 0x03, 0x7f, 0x01,
    ]),
    ...sec(3, [1, 0]),
    ...sec(7, [1, ...str('dispatch'), 0x00, 0x00]),
    ...sec(10, [1, ...u32(body.length), ...body]),
  ]));
}

// The f_<va> imports use the C ABI: no arguments/results, guest registers in
// shared memory. A Wasm relay keeps JS frames out of calls that may suspend.
// Its table is filled when the plugin becomes available, after engine instantiation.
// The module is written into one buffer (a list of numbers per name cost about a second of the start-up).
function forwarders(names: string[]): WebAssembly.Module {
  const n = names.length;
  const text = new TextEncoder().encode(names.join(''));
  let chars = 0;
  for (const s of names) chars += s.length;
  if (text.length !== chars) throw new Error('xmod: an engine import name is not ASCII');
  let exportBytes = 0, bodyBytes = 0;
  for (let i = 0; i < n; i++) {
    const len = names[i]!.length;
    exportBytes += lebSize(len) + len + 1 + lebSize(i);
    const body = 6 + slebSize(i);
    bodyBytes += lebSize(body) + body;
  }
  const sec = (content: number): number => 1 + lebSize(content) + content;
  const importC = 14 + lebSize(n), funcC = lebSize(n) + n, exportC = lebSize(n) + exportBytes, codeC = lebSize(n) + bodyBytes;
  const size = 8 + 6 + sec(importC) + sec(funcC) + sec(exportC) + sec(codeC);
  const b = new Uint8Array(size);
  let p = 0;
  const byte = (x: number): void => { b[p++] = x; };
  const u32 = (x: number): void => { do { const v = x & 127; x >>>= 7; byte(v | (x ? 128 : 0)); } while (x); };
  const sleb = (x: number): void => { for (;;) { const v = x & 127; x >>= 7; if (x === 0 && !(v & 64)) return byte(v); byte(v | 128); } };
  const str = (s: string): void => { u32(s.length); for (let j = 0; j < s.length; j++) byte(s.charCodeAt(j)); };
  const section = (id: number, content: number): void => { byte(id); u32(content); };
  [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].forEach(byte);
  section(1, 4); byte(1); byte(0x60); byte(0); byte(0);                       // one type: no parameters, no results
  section(2, importC); u32(1); str('env'); str('table'); byte(1); byte(0x70); byte(0); u32(n);   // env.table: funcref, at least n
  section(3, funcC); u32(n); for (let i = 0; i < n; i++) byte(0);
  section(7, exportC); u32(n);
  let at = 0;
  for (let i = 0; i < n; i++) { const len = names[i]!.length; u32(len); for (let j = 0; j < len; j++) byte(text[at++]!); byte(0); u32(i); }
  section(10, codeC); u32(n);
  for (let i = 0; i < n; i++) { u32(6 + slebSize(i)); byte(0); byte(0x41); sleb(i); byte(0x11); byte(0); byte(0); byte(0x0b); }
  if (p !== size) throw new Error('xmod: the forwarders module is not the size its sections say');
  return new WebAssembly.Module(b);
}

export class XmodLoader {
  private readonly slots = new Map<string, number>();
  private table: WebAssembly.Table | null = null;
  private dispatchTable: WebAssembly.Table | null = null;
  private dispatchPages: WebAssembly.Memory | null = null;
  private dispatchCount: WebAssembly.Global | null = null;
  private dispatchFallback: WebAssembly.Global | null = null;
  private readonly loaded = new Set<string>();
  private readonly root: string;
  private readonly lazy: LazyFileSource[];
  private readonly engineExports: () => Record<string, unknown> | null;
  private readonly memory: () => WebAssembly.Memory | null;
  private readonly syncSab: SharedArrayBuffer;
  private readonly syncView: Int32Array;
  private localSynced = 0;

  constructor(
    root: string,
    lazy: LazyFileSource[],
    engineExports: () => Record<string, unknown> | null,
    memory: () => WebAssembly.Memory | null,
    syncSab?: SharedArrayBuffer,
  ) {
    this.root = root;
    this.lazy = lazy;
    this.engineExports = engineExports;
    this.memory = memory;
    this.syncSab = syncSab ?? new SharedArrayBuffer(XMOD_SYNC_WORDS * 4);
    this.syncView = new Int32Array(this.syncSab);
  }

  /** Shared descriptor handed to dedicated OS Web Worker pthreads so they can mirror every loaded xmod. */
  getSyncDescriptor(): XmodSyncDescriptor {
    return {
      root: this.root,
      lazy: this.lazy.map((f) => f.shared),
      syncSab: this.syncSab,
    };
  }

  private instantiateLazyIndex(lazyIdx: number): boolean {
    const src = this.lazy[lazyIdx];
    if (!src) return false;
    const wasmPath = `${this.root}/${src.path}`;
    if (this.loaded.has(wasmPath)) return false;
    const ex = this.engineExports();
    if (!ex) throw new Error('xmod: the engine has no exports yet');
    const code = new Uint8Array(src.size);
    if (src.readInto(code, 0) !== src.size) throw new Error(`xmod: ${wasmPath} is shorter than its manifest size`);
    const mod = new WebAssembly.Module(code);
    const c: Record<string, unknown> = {};
    for (const i of WebAssembly.Module.imports(mod)) {
      if (i.module !== 'c') throw new Error(`xmod: ${wasmPath} imports ${i.module}.${i.name}; only the engine's exports (module c) are supplied`);
      // the link wraps some imports (link.rsp --wrap): a reference to the name goes to its __wrap_ function, as in the engine
      const v = ex[i.name] ?? ex[`__wrap_${i.name}`];
      if (v === undefined) throw new Error(`xmod: ${wasmPath} imports c.${i.name}, which the engine does not export`);
      c[i.name] = v;
    }
    const inst = new WebAssembly.Instance(mod, { c } as WebAssembly.Imports);
    const xmodCall = inst.exports.xmod_call;
    if (typeof xmodCall === 'function' && this.dispatchTable && this.dispatchCount && this.dispatchFallback) {
      const idx = this.dispatchCount.value as number;
      if (idx >= this.dispatchTable.length) this.dispatchTable.grow(Math.max(256, this.dispatchTable.length));
      this.dispatchTable.set(idx, xmodCall);
      this.dispatchCount.value = idx + 1;
      const mem = this.memory();
      if (!mem || !this.indexPluginPages(wasmPath, idx, new Uint8Array(mem.buffer))) {
        this.dispatchFallback.value = (this.dispatchFallback.value as number) + 1;
      }
    }
    if (this.table) {
      for (const [k, v] of Object.entries(inst.exports)) {
        const slot = this.slots.get(k);
        if (slot !== undefined && typeof v === 'function') this.table.set(slot, v);
      }
    }
    this.loaded.add(wasmPath);
    return true;
  }

  /** Synchronizes any xmod plugins loaded on Worker #1 since the last check (single relaxed atomic load on the fast path). */
  syncFromShared(): number {
    const count = Atomics.load(this.syncView, 0);
    if (count <= this.localSynced) return 0;
    let added = 0;
    while (this.localSynced < count) {
      const lazyIdx = Atomics.load(this.syncView, 1 + this.localSynced);
      this.localSynced++;
      if (lazyIdx >= 0 && lazyIdx < this.lazy.length && this.instantiateLazyIndex(lazyIdx)) {
        added++;
      }
    }
    return added;
  }

  /** Bind the engine's single pure-Wasm separate-plugin dispatcher (`env.fle_xmod_dispatch_imp`), with zero JS frames. */
  bindDispatch(): DispatchFn {
    if (this.dispatchTable) throw new Error('xmod: engine dispatch is already bound');
    const initial = 512;
    this.dispatchTable = new WebAssembly.Table({ element: 'anyfunc', initial });
    this.dispatchPages = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    this.dispatchCount = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
    this.dispatchFallback = new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
    const inst = new WebAssembly.Instance(dispatcherModule(initial), {
      env: { table: this.dispatchTable, mem: this.dispatchPages, count: this.dispatchCount, fallback: this.dispatchFallback },
    });
    return inst.exports.dispatch as DispatchFn;
  }

  private indexPluginPages(wasmPath: string, slot: number, bytes: Uint8Array): boolean {
    if (!this.dispatchPages || slot >= 0xfffe) return false;
    const m = /\.([0-9a-f]+)\.wasm$/i.exec(wasmPath);
    if (!m) return false;
    const base = parseInt(m[1]!, 16) >>> 0;
    if ((base & 0xffff) !== 0 || base + 0x100 > bytes.length) return false;
    if (bytes[base] !== 0x4d || bytes[base + 1] !== 0x5a) return false;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const lfanew = dv.getUint32(base + 0x3c, true);
    const pe = base + lfanew;
    if (lfanew > 0x1000 || pe + 24 + 60 > bytes.length) return false;
    if (dv.getUint32(pe, true) !== 0x00004550) return false;
    const sizeOfImage = dv.getUint32(pe + 24 + 56, true);
    const end = base + sizeOfImage;
    if (sizeOfImage === 0 || end > 0x80000000) return false;
    const loPage = base >>> 16;
    const hiPage = (end - 1) >>> 16;
    const pageMap = new Uint16Array(this.dispatchPages.buffer);
    for (let p = loPage; p <= hiPage; p++) {
      if (pageMap[p] !== 0) return false;
    }
    const entry = slot + 1;
    for (let p = loPage; p <= hiPage; p++) pageMap[p] = entry;
    return true;
  }

  /** Bind the engine's imports before it exists, without a JS forwarding frame. Unloaded slots trap. */
  bind(names: string[]): Record<string, Fn> {
    if (this.table) throw new Error('xmod: engine imports are already bound');
    this.table = new WebAssembly.Table({ element: 'anyfunc', initial: names.length });
    names.forEach((name, i) => this.slots.set(name, i));
    return new WebAssembly.Instance(forwarders(names), { env: { table: this.table } }).exports as Record<string, Fn>;
  }

  /** fle_xmod_load: the C string at ptr is the DLL's path. 1 when the separate module of that DLL is instantiated (now, or before), 0 when the DLL has none */
  loadAt(ptr: number): number {
    const mem = this.memory();
    const ex = this.engineExports();
    if (!mem || !ex) throw new Error('xmod: the engine has no memory or exports yet');
    const bytes = new Uint8Array(mem.buffer);
    ptr >>>= 0;
    const end = bytes.indexOf(0, ptr);
    if (end < 0) throw new Error(`xmod: no terminated module path at ${ptr}`);
    const dll = new TextDecoder().decode(bytes.slice(ptr, end));
    const wasmPath = dll.replace(/\.dll$/i, '.wasm');
    if (wasmPath === dll) return 0;
    const lazyIdx = this.lazy.findIndex((f) => `${this.root}/${f.path}` === wasmPath);
    if (lazyIdx < 0) return 0;
    if (this.loaded.has(wasmPath)) return 1;
    this.instantiateLazyIndex(lazyIdx);
    const count = Atomics.load(this.syncView, 0);
    if (count + 1 < XMOD_SYNC_WORDS) {
      Atomics.store(this.syncView, 1 + count, lazyIdx);
      Atomics.store(this.syncView, 0, count + 1);
      this.localSynced = Math.max(this.localSynced, count + 1);
    }
    return 1;
  }
}

/** the engine's imports for the separate modules: supplies env.fle_xmod_dispatch_imp (pure-Wasm xmod_call relay) and/or legacy env.f_<va> forwarders. */
export function installXmod(imports: WebAssembly.Imports, module: WebAssembly.Module, loader: XmodLoader): void {
  const env = (imports.env ??= {}) as Record<string, unknown>;
  const imps = WebAssembly.Module.imports(module);
  if (imps.some((i) => i.module === 'env' && i.kind === 'function' && i.name === 'fle_xmod_dispatch_imp')) {
    env.fle_xmod_dispatch_imp = loader.bindDispatch();
  }
  const names = [...new Set(imps.filter((i) => i.module === 'env' && i.kind === 'function' && i.name.startsWith('f_')).map((i) => i.name))];
  // the forwarders are the prototype of env, not copies of its properties (405,737 copies took about a third of a second); the engine's imports are looked up through the prototype
  if (names.length) Object.setPrototypeOf(env, loader.bind(names));
}
